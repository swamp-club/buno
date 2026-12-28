/**
 * `Deno.Command`, `Deno.ChildProcess`, `Deno.spawn`, `Deno.spawnAndWait`,
 * `Deno.spawnAndWaitSync`, and `Deno.kill` over `Bun.spawn` /
 * `Bun.spawnSync` (B5). Loaded lazily by src/deno.ts.
 *
 * Measured on Deno 2.9.8:
 * - `output()`/`outputSync()` default to `stdin: "null"`, `stdout`/`stderr:
 *   "piped"`; `spawn()` defaults all three to `"inherit"`. Bun's own
 *   defaults match neither, so all three are always passed.
 * - `output()`/`outputSync()` with `stdin: "piped"` throw `TypeError`.
 * - A missing executable throws `NotFound` (`Failed to spawn '<cmd>':
 *   entity not found`) synchronously from `spawn()`, `output()`, and
 *   `outputSync()` (Deno's `output()` spawns before it returns a promise).
 * - `status` and the output's `success`/`code`/`signal` come from a
 *   null-prototype object; a signal death reports `code: 128 + signo`.
 * - A pre-aborted `signal` is ignored by `spawn()` (the child runs) and
 *   kills the child from `output()`; Bun's `spawn` would throw instead.
 * - Reading an unpiped `stdout`/`stderr` throws `TypeError`.
 */

import { realpathSync, rmSync, type Stats, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { type DenoCliScript, translateDenoCli } from "./deno_cli.ts";
import { errorClassForCode, formatOsErrorMessage, mapError, NotFound, pathFromURL } from "./errors.ts";
import { checkWindowsKill, isStandalone, kill as processKill, signalName, signalNumber, windowsKillSignal } from "./process.ts";
import { canWaitForOutput, nearDescriptorLimit, openPipe, type Pipe, PipeReader, waitForOutput } from "./pipe.ts";
import { bunoSourceFile } from "./source_files.ts";

type Stdio = "inherit" | "piped" | "null";

export interface CommandOptions {
  args?: string[];
  cwd?: string | URL;
  clearEnv?: boolean;
  env?: Record<string, string>;
  uid?: number;
  gid?: number;
  signal?: AbortSignal;
  stdin?: Stdio;
  stdout?: Stdio;
  stderr?: Stdio;
  windowsRawArguments?: boolean;
  detached?: boolean;
}

export interface CommandStatus {
  success: boolean;
  code: number;
  signal: string | null;
}

export interface CommandOutput extends CommandStatus {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

const isWindows = process.platform === "win32";

function bunStdio(v: Stdio | undefined, fallback: Stdio): "inherit" | "pipe" | "ignore" {
  const s = v ?? fallback;
  switch (s) {
    case "inherit":
      return "inherit";
    case "piped":
      return "pipe";
    case "null":
      return "ignore";
    default:
      throw new TypeError(`Invalid stdio option: ${String(s)}`);
  }
}

/**
 * On Windows a killed child exits through TerminateProcess(handle, 1), so
 * Deno reports code 1 and no signal; Bun reports the signal it was sent.
 */
function makeStatus(exitCode: number | null, signalCode: string | null): CommandStatus {
  const status = Object.create(null) as CommandStatus;
  if (signalCode && isWindows) {
    status.success = false;
    status.code = 1;
    status.signal = null;
  } else if (signalCode) {
    const signo = signalNumber(signalCode) ?? 0;
    status.success = false;
    status.code = 128 + signo;
    status.signal = signalCode;
  } else {
    status.success = exitCode === 0;
    status.code = exitCode ?? 1;
    status.signal = null;
  }
  return status;
}

function makeOutput(status: CommandStatus, stdout: Uint8Array | null, stderr: Uint8Array | null): CommandOutput {
  return {
    success: status.success,
    code: status.code,
    signal: status.signal,
    get stdout(): Uint8Array {
      if (stdout == null) throw new TypeError("Cannot get 'stdout': 'stdout' is not piped");
      return stdout;
    },
    get stderr(): Uint8Array {
      if (stderr == null) throw new TypeError("Cannot get 'stderr': 'stderr' is not piped");
      return stderr;
    },
  };
}

function plainBytes(buf: Uint8Array | undefined | null): Uint8Array {
  if (!buf) return new Uint8Array(0);
  if (Object.getPrototypeOf(buf) === Uint8Array.prototype) return buf;
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
}

interface Prepared {
  cmd: string[];
  cwd: string | undefined;
  env: Record<string, string>;
  original: string;
  options: CommandOptions;
  /**
   * A `deno eval` child of `Deno.execPath()` (src/deno_cli.ts): its code,
   * written to a file by `writeEvalScript()` just before the spawn, and the
   * index in `cmd` the file's path goes to.
   */
  evalScript?: { source: string; extension: string; index: number; path?: string };
}

// The output path must survive user code that replaces `Promise.prototype.then`
// or `Array.prototype[Symbol.iterator]` (upstream commandWithPrototypePollution),
// so it uses index loops and `await`, never spreads, destructuring, `for…of`
// over arrays, `Promise.all`, or `.then`.

function ownEntries(o: Record<string, unknown>): [string, unknown][] {
  const keys = Object.keys(o);
  const out: [string, unknown][] = [];
  for (let i = 0; i < keys.length; i++) out[out.length] = [keys[i]!, o[keys[i]!]];
  return out;
}

/** How Deno's op names a value that is not the string it expects (measured on 2.9.8). */
function serdeKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "number":
      return "Number";
    case "boolean":
      return "Boolean";
    case "undefined":
    case "symbol":
    case "bigint":
    case "function":
      return typeof value;
    default:
      return value instanceof Date ? "Date" : "unknown";
  }
}

function prepare(command: string | URL, options: CommandOptions | undefined): Prepared {
  const o = options ?? {};
  const original = command instanceof URL ? pathFromURL(command) : String(command);
  const rawArgs = o.args ?? [];
  // An empty one is none, as in Deno.
  const cwd = o.cwd === undefined || o.cwd === "" ? undefined : pathFromURL(o.cwd);
  // Deno passes the environment as it is now (including Deno.env.set and
  // deletions), so it is always built from process.env; Bun would otherwise
  // inherit the environment the process started with.
  const env: Record<string, string> = {};
  if (!o.clearEnv) {
    const base = ownEntries(process.env as Record<string, unknown>);
    for (let i = 0; i < base.length; i++) {
      const v = base[i]![1];
      if (v !== undefined) env[base[i]![0]] = String(v);
    }
  }
  if (o.env) {
    const extra = ownEntries(o.env);
    for (let i = 0; i < extra.length; i++) {
      const value = extra[i]![1];
      // Deno's op takes strings only; `String(undefined)` would hand the
      // child the text "undefined" for `env: { KEY: maybeUnset }`.
      if (typeof value !== "string") {
        throw new TypeError(`serde_v8 error: invalid type; expected: string, got: ${serdeKind(value)}`);
      }
      env[extra[i]![0]] = value;
    }
  }
  let resolved = original;
  if (!/[\\/]/.test(original)) {
    // A bare name is looked up on the child's PATH, falling back to ours (as
    // Deno does when a cleared environment has no PATH).
    const PATH = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path;
    const found = Bun.which(original, { PATH, cwd });
    if (found) resolved = found;
  } else if (!isAbsolute(original)) {
    // A relative path with a separator is relative to the child's cwd (ours
    // without a `cwd` option); Deno spawns, and reports, the absolute path.
    resolved = cwd !== undefined ? resolvePath(cwd, original) : resolvePath(original);
  }
  const cmd: string[] = [resolved];
  for (let i = 0; i < rawArgs.length; i++) cmd[cmd.length] = String(rawArgs[i]);
  const p: Prepared = { cmd, cwd, env, original, options: o };
  // Only a path (as `Deno.execPath()` is): a bare `bun` found on PATH is the
  // same file, but `bun run <script>` there means bun's own `run`.
  if (/[\\/]/.test(original) && isOwnExecutable(resolved)) translateDenoChild(p);
  return p;
}

let ownExecutable: string | undefined;

/**
 * Whether `path` is `Deno.execPath()`, the running bun. Never in a compiled
 * executable: there `Deno.execPath()` is the program itself, and Deno hands
 * `run ...` to the program as its own arguments too.
 */
function isOwnExecutable(path: string): boolean {
  if (isStandalone()) return false;
  if (path === process.execPath) return true;
  try {
    ownExecutable ??= realpathSync(process.execPath);
    return realpathSync(path) === ownExecutable;
  } catch {
    return false;
  }
}

/**
 * The import plugin's settings a `clearEnv` child keeps (it would otherwise
 * lose its prepared cache), and the Bun install cache its on-demand
 * `bun install` uses.
 */
const IMPORT_ENV = [
  "BUNO_IMPORTS_CACHE_DIR",
  "BUNO_PACKAGE_CACHE_DIR",
  "BUNO_REMOTE_CACHE_DIR",
  "BUNO_ALLOW_REMOTE",
  "BUN_INSTALL_CACHE_DIR",
];

/** Rewrites `deno run` / `deno eval` arguments to `Deno.execPath()` into bun's (src/deno_cli.ts). */
function translateDenoChild(p: Prepared): void {
  const imports = bunoSourceFile("imports.ts");
  const polyfill = bunoSourceFile("polyfill.ts");
  if (imports === undefined || polyfill === undefined) return;
  const childCwd = p.cwd === undefined ? process.cwd() : resolvePath(p.cwd);
  const t = translateDenoCli(p.cmd.slice(1), childCwd, { imports, polyfill });
  if (!t) return;
  const given = p.options.env ?? {};
  for (let i = 0; i < IMPORT_ENV.length; i++) {
    const key = IMPORT_ENV[i]!;
    if (Object.hasOwn(given, key)) continue;
    const ours = process.env[key];
    if (ours === undefined || ours === "") continue;
    // Our relative cache directories are relative to our working directory, not the child's.
    p.env[key] = key === "BUNO_ALLOW_REMOTE" ? ours : resolvePath(ours);
  }
  // Our config is not the child's: Deno finds the child's from its own
  // flags and working directory, so an inherited one is dropped.
  if (!Object.hasOwn(given, "BUNO_DENO_CONFIG")) delete p.env.BUNO_DENO_CONFIG;
  const envKeys = Object.keys(t.env);
  for (let i = 0; i < envKeys.length; i++) p.env[envKeys[i]!] = t.env[envKeys[i]!]!;
  const cmd: string[] = [p.cmd[0]!];
  for (let i = 0; i < t.bunArgs.length; i++) cmd[cmd.length] = t.bunArgs[i]!;
  const script: DenoCliScript = t.script;
  if (script.kind === "file") cmd[cmd.length] = script.path;
  else {
    p.evalScript = { source: script.source, extension: script.extension, index: cmd.length };
    cmd[cmd.length] = "";
  }
  for (let i = 0; i < t.scriptArgs.length; i++) cmd[cmd.length] = t.scriptArgs[i]!;
  p.cmd = cmd;
}

let evalSeq = 0;
/** Eval files not yet removed, each with whether its child is still running. */
const pendingEvalFiles = new Map<string, () => boolean>();
let exitHookInstalled = false;

/** Marks the eval file of `p` as in use while `proc` runs (see `writeEvalScript`). */
function trackEvalChild(p: Prepared, proc: { exitCode: number | null; signalCode: unknown }): void {
  const path = p.evalScript?.path;
  if (path !== undefined && pendingEvalFiles.has(path)) {
    pendingEvalFiles.set(path, () => proc.exitCode === null && proc.signalCode == null);
  }
}

function removeEvalFile(path: string): void {
  pendingEvalFiles.delete(path);
  try {
    rmSync(path, { force: true });
  } catch {
    // ignore
  }
}

/**
 * Writes a `deno eval` child's code to `$deno$eval-<pid>-<n>.<ext>` in the
 * child's working directory (where Deno resolves eval code from; the system
 * temporary directory when that is not writable), puts its path in `cmd`,
 * and returns the function that removes it. Runs after the cwd checks, so a
 * spawn that fails before this leaves no file behind. A process `exit`
 * listener removes the files of children that have exited (not on
 * `Deno.exit()`, which skips `exit` listeners, as Deno's does). A child still
 * running then (an unref'd or detached one) may not have read its file yet:
 * it removes the file itself when it exits (`BUNO_DENO_EVAL_FILE`,
 * src/imports.ts).
 */
function writeEvalScript(p: Prepared): () => void {
  const e = p.evalScript;
  if (!e) return () => {};
  const dirs = [p.cwd === undefined ? process.cwd() : resolvePath(p.cwd), tmpdir()];
  // Readable by its owner only (the code may hold secrets, and the fallback
  // is the shared temporary directory), unless the child runs as another user.
  const mode = p.options.uid === undefined ? 0o600 : 0o644;
  let path: string | undefined;
  let lastError: unknown;
  for (let i = 0; i < dirs.length && path === undefined; i++) {
    // A name taken (a file left by an earlier process with our pid) moves on
    // to the next number in the same directory: only another error falls
    // back to the temporary directory, where relative imports would differ.
    for (let attempt = 0; attempt < 100 && path === undefined; attempt++) {
      const candidate = join(dirs[i]!, `$deno$eval-${process.pid}-${++evalSeq}${e.extension}`);
      try {
        writeFileSync(candidate, e.source, { flag: "wx", mode });
        path = candidate;
      } catch (err) {
        lastError = err;
        if ((err as { code?: unknown })?.code !== "EEXIST") break;
      }
    }
  }
  if (path === undefined) throw mapError(lastError);
  p.cmd[e.index] = path;
  e.path = path;
  p.env.BUNO_DENO_EVAL_FILE = path;
  pendingEvalFiles.set(path, () => false);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      pendingEvalFiles.forEach((running, f) => {
        if (!running()) removeEvalFile(f);
      });
    });
  }
  const written = path;
  return () => removeEvalFile(written);
}

/**
 * The async spawn paths (`spawn()`, `output()`) check `cwd` first and report
 * `NotFound` with Deno's wording; `outputSync()` reports the OS error.
 */
function checkCwd(p: Prepared): void {
  if (p.cwd === undefined) return;
  let st: Stats;
  try {
    st = statSync(p.cwd);
  } catch {
    throw cwdNotFound(`Failed to spawn '${p.cmd[0]}': No such cwd '${p.cwd}'`);
  }
  if (!st.isDirectory()) {
    throw cwdNotFound(`Failed to spawn '${p.cmd[0]}': cwd is not a directory '${p.cwd}'`);
  }
}

/** Deno reports both cwd failures as `NotFound` with `code: "ENOENT"`. */
function cwdNotFound(message: string): NotFound {
  const err = new NotFound(message) as NotFound & { code?: string };
  err.code = "ENOENT";
  return err;
}

/** Deno's spawn failure: `Failed to spawn '<cmd>': <reason>`. */
function spawnError(err: unknown, p: Prepared): unknown {
  const e = err as { code?: string; errno?: number; message?: string };
  const code = typeof e?.code === "string" ? e.code : undefined;
  if (!code) return err;
  let message: string;
  if (/^Executable not found/.test(e.message ?? "")) {
    message = `Failed to spawn '${p.original}': entity not found`;
  } else {
    message = `Failed to spawn '${p.cmd[0]}': ${formatOsErrorMessage(code, undefined, undefined, undefined, e.errno)}`;
  }
  const Ctor = errorClassForCode(code);
  const mapped = new Ctor(message) as Error & { code?: string };
  mapped.code = code;
  return mapped;
}

interface SpawnSpec {
  stdin: Stdio;
  stdout: Stdio;
  stderr: Stdio;
  detached: boolean;
}

type Subprocess = Bun.Subprocess<"pipe" | "inherit" | "ignore", "pipe" | "inherit" | "ignore", "pipe" | "inherit" | "ignore">;

/** Our own pipes for piped output (src/pipe.ts); where unset, Bun's are used. */
interface OutputPipes {
  stdout: Pipe | undefined;
  stderr: Pipe | undefined;
}

interface Spawned extends OutputPipes {
  proc: Subprocess;
}

function openPipes(spec: SpawnSpec): OutputPipes {
  return {
    stdout: spec.stdout === "piped" ? openPipe() : undefined,
    stderr: spec.stderr === "piped" ? openPipe() : undefined,
  };
}

/** What `spawn()` reads our own pipes with. */
interface OutputReaders {
  stdout: PipeReader | undefined;
  stderr: PipeReader | undefined;
}

/**
 * Made before the child is spawned: the first one in a process takes some
 * milliseconds, and a child that exits within them would be gone before the
 * caller has its stdin, where the first write would throw `BrokenPipe`.
 */
function openReaders({ stdout, stderr }: OutputPipes): OutputReaders {
  try {
    return { stdout: stdout && new PipeReader(stdout), stderr: stderr && new PipeReader(stderr) };
  } catch (err) {
    stdout?.close();
    stderr?.close();
    throw err;
  }
}

function bunSpawn(p: Prepared, spec: SpawnSpec, pipes: OutputPipes = openPipes(spec)): Spawned {
  const o = p.options;
  const { stdout, stderr } = pipes;
  // Whatever fails from here on (an invalid stdio option too), the pipes are closed.
  try {
    const opts: Record<string, unknown> = {
      cwd: p.cwd,
      env: p.env,
      stdin: bunStdio(spec.stdin, spec.stdin),
      stdout: stdout ? stdout.writeFd : bunStdio(spec.stdout, spec.stdout),
      stderr: stderr ? stderr.writeFd : bunStdio(spec.stderr, spec.stderr),
      windowsVerbatimArguments: !!o.windowsRawArguments,
      detached: spec.detached,
    };
    if (!isWindows) {
      if (o.uid !== undefined) opts.uid = o.uid;
      if (o.gid !== undefined) opts.gid = o.gid;
    }
    // deno-lint-ignore no-explicit-any
    const proc = Bun.spawn(p.cmd, opts as any) as any;
    stdout?.closeWrite();
    stderr?.closeWrite();
    return { proc, stdout, stderr };
  } catch (err) {
    stdout?.close();
    stderr?.close();
    throw spawnError(err, p);
  }
}

// ---------------------------------------------------------------------------
// ReadableStreamWithCollectors
//
// bun-types 1.4.5 already declares `text()`, `bytes()` and `json()` on
// ReadableStream (Bun's own collectors, overrides.d.ts), so those three are
// marked `override`: buno ships .ts sources, and a consumer's `tsc` checks
// them under its own settings, where `bun init` turns on noImplicitOverride
// (TS4114 otherwise). `arrayBuffer()` is not declared there.

export class ReadableStreamWithCollectors extends ReadableStream<Uint8Array> {
  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await collect(this);
    return bytes.buffer.byteLength === bytes.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : (bytes.slice().buffer as ArrayBuffer);
  }
  override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return await collect(this);
  }
  override async json(): Promise<unknown> {
    return JSON.parse(new TextDecoder().decode(await collect(this)));
  }
  override async text(): Promise<string> {
    return new TextDecoder().decode(await collect(this));
  }
}

async function collect(stream: { getReader(): unknown }): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  // The reader is kept, as Deno keeps it: a collected stream stays locked, so
  // a second `output()` (or `text()`, `bytes()`...) throws instead of
  // resolving with nothing.
  const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** A `PipeReader`, or the reader of a stream of Bun's. */
interface OutputReader {
  read(): Promise<{ done?: boolean; value?: Uint8Array }>;
  cancel(reason: unknown): Promise<void>;
}

/** `source` is called when a consumer first reads or cancels. */
function wrapReadable(source: () => OutputReader): ReadableStreamWithCollectors {
  let reader: OutputReader | undefined;
  const getReader = () => reader ??= source();
  /** What a BYOB read had no room for, handed out before the pipe is read again. */
  let leftover: Uint8Array | undefined;
  // A byte stream, as Deno's is: upstream tests read child output with
  // `getReader({ mode: "byob" })` one byte at a time.
  return new ReadableStreamWithCollectors(
    {
      type: "bytes",
      async pull(controller) {
        try {
          let chunk = leftover;
          leftover = undefined;
          while (!chunk?.byteLength) {
            const { done, value } = await getReader().read();
            if (done) {
              controller.close();
              controller.byobRequest?.respond(0);
              return;
            }
            chunk = plainBytes(value!);
          }
          const req = controller.byobRequest;
          if (req?.view) {
            const view = new Uint8Array(req.view.buffer, req.view.byteOffset, req.view.byteLength);
            const n = Math.min(view.byteLength, chunk.byteLength);
            view.set(chunk.subarray(0, n));
            if (n < chunk.byteLength) leftover = chunk.slice(n);
            req.respond(n);
          } else {
            controller.enqueue(chunk.slice());
          }
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel(reason) {
        await getReader().cancel(reason).catch(() => {});
      },
    },
    // No read until a consumer asks: a pending read of the pipe keeps the
    // event loop alive, so `ChildProcess.unref()` could not let the process exit.
    { highWaterMark: 0 },
  );
}

function wrapWritable(sink: Bun.FileSink): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      try {
        // A number once written, a promise under backpressure (rejected with
        // EPIPE when the child closed its end), `true` when Bun already closed
        // the sink because the child exited.
        const written = sink.write(chunk) as unknown;
        if (written === true) throw Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" });
        await written;
        await sink.flush();
      } catch (err) {
        throw mapError(err);
      }
    },
    async close() {
      await sink.end();
    },
    async abort() {
      try {
        await sink.end();
      } catch {
        // ignore
      }
    },
  });
}

function outputStream(spawned: Spawned, name: "stdout" | "stderr"): ReadableStream<Uint8Array> {
  return spawned[name]?.stream() ?? spawned.proc[name] as ReadableStream<Uint8Array>;
}

// ---------------------------------------------------------------------------
// ChildProcess

const illegalConstructorKey = Symbol("illegalConstructorKey");

interface ChildInit {
  spawned: Spawned;
  readers: OutputReaders;
  spec: SpawnSpec;
  signal: AbortSignal | undefined;
}

export class ChildProcess implements AsyncDisposable {
  #proc: Subprocess;
  #pid: number;
  #stdin: WritableStream<Uint8Array> | null = null;
  #stdout: ReadableStreamWithCollectors | null = null;
  #stderr: ReadableStreamWithCollectors | null = null;
  #pipes: PipeReader[] = [];
  #status: Promise<CommandStatus>;
  #waitComplete = false;

  get pid(): number {
    return this.#pid;
  }

  get stdin(): WritableStream<Uint8Array> {
    if (this.#stdin == null) throw new TypeError("Cannot get 'stdin': 'stdin' is not piped");
    return this.#stdin;
  }

  get stdout(): ReadableStreamWithCollectors {
    if (this.#stdout == null) throw new TypeError("Cannot get 'stdout': 'stdout' is not piped");
    return this.#stdout;
  }

  get stderr(): ReadableStreamWithCollectors {
    if (this.#stderr == null) throw new TypeError("Cannot get 'stderr': 'stderr' is not piped");
    return this.#stderr;
  }

  constructor(key: unknown = null, init: ChildInit | null = null) {
    if (key !== illegalConstructorKey || !init) {
      throw new TypeError("Illegal constructor");
    }
    const { spawned: { proc }, readers, spec, signal } = init;
    this.#proc = proc;
    this.#pid = proc.pid;
    if (spec.stdin === "piped") this.#stdin = wrapWritable(proc.stdin as Bun.FileSink);
    if (spec.stdout === "piped") this.#stdout = this.#output(proc, readers, "stdout");
    if (spec.stderr === "piped") this.#stderr = this.#output(proc, readers, "stderr");

    const onAbort = () => {
      try {
        this.kill("SIGTERM");
      } catch {
        // ignore (denoland/deno#27112)
      }
    };
    // Like Deno, a signal that is already aborted is ignored by spawn().
    if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
    this.#status = proc.exited.then(() => {
      signal?.removeEventListener("abort", onAbort);
      this.#waitComplete = true;
      return makeStatus(proc.exitCode, proc.signalCode === null ? null : String(proc.signalCode));
    });
  }

  #output(proc: Subprocess, readers: OutputReaders, name: "stdout" | "stderr"): ReadableStreamWithCollectors {
    const reader = readers[name];
    // On Bun 1.4.5 merely materializing `Subprocess.stdout`/`stderr` refs the
    // event loop until the pipe closes, whatever `unref()` says, so they are
    // touched only when a consumer reads.
    if (!reader) return wrapReadable(() => (proc[name] as ReadableStream<Uint8Array>).getReader());
    this.#pipes.push(reader);
    const stream = wrapReadable(() => reader);
    reader.drainAfter(stream);
    return stream;
  }

  get status(): Promise<CommandStatus> {
    return this.#status;
  }

  async output(): Promise<CommandOutput> {
    if (this.#stdout?.locked) throw new TypeError("Cannot collect output: 'stdout' is locked");
    if (this.#stderr?.locked) throw new TypeError("Cannot collect output: 'stderr' is locked");
    const [status, stdout, stderr] = await Promise.all([
      this.#status,
      this.#stdout ? collect(this.#stdout) : null,
      this.#stderr ? collect(this.#stderr) : null,
    ]);
    return makeOutput(status, stdout, stderr);
  }

  kill(signo: string | number = "SIGTERM"): void {
    if (this.#waitComplete) throw new TypeError("Child process has already terminated");
    let n: number;
    if (typeof signo === "number") n = signo;
    else {
      const s = signalNumber(String(signo));
      if (s === undefined) throw new TypeError(`Invalid signal: ${String(signo)}`);
      n = s;
    }
    checkWindowsKill(this.#proc.pid, n);
    this.#proc.kill(windowsKillSignal(n));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      if (!this.#waitComplete) this.#proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await this.#status;
  }

  ref(): void {
    this.#proc.ref();
    for (const pipe of this.#pipes) pipe.ref(true);
  }

  unref(): void {
    this.#proc.unref();
    for (const pipe of this.#pipes) pipe.ref(false);
  }
}

// ---------------------------------------------------------------------------
// Command

function spawnChild(command: string | URL, options: CommandOptions | undefined): ChildProcess {
  const p = prepare(command, options);
  checkCwd(p);
  const spec: SpawnSpec = {
    stdin: options?.stdin ?? "inherit",
    stdout: options?.stdout ?? "inherit",
    stderr: options?.stderr ?? "inherit",
    detached: !!options?.detached,
  };
  const cleanup = writeEvalScript(p);
  let readers: OutputReaders | undefined;
  let spawned: Spawned;
  try {
    const pipes = openPipes(spec);
    readers = openReaders(pipes);
    spawned = bunSpawn(p, spec, pipes);
  } catch (err) {
    void readers?.stdout?.cancel();
    void readers?.stderr?.cancel();
    cleanup();
    throw err;
  }
  const { proc } = spawned;
  if (p.evalScript) {
    trackEvalChild(p, proc);
    proc.exited.then(cleanup, cleanup);
  }
  return new ChildProcess(illegalConstructorKey, { spawned, readers, spec, signal: options?.signal });
}

/**
 * `Command#output()`: the child is spawned synchronously, so a spawn failure
 * throws from `output()` itself (as Deno's op does), and the rest is async.
 */
function spawnOutput(command: string | URL, options: CommandOptions | undefined): Promise<CommandOutput> {
  const p = prepare(command, options);
  checkCwd(p);
  const spec: SpawnSpec = {
    stdin: options?.stdin ?? "null",
    stdout: options?.stdout ?? "piped",
    stderr: options?.stderr ?? "piped",
    // Deno ignores the option here: the child stays in our process group, so Ctrl-C reaches it.
    detached: false,
  };
  const cleanup = writeEvalScript(p);
  let spawned: Spawned;
  try {
    spawned = bunSpawn(p, spec);
  } catch (err) {
    cleanup();
    throw err;
  }
  const { proc } = spawned;
  trackEvalChild(p, proc);
  const signal = options?.signal;
  let onAbort: (() => void) | undefined;
  if (signal) {
    onAbort = () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore (denoland/deno#27112)
      }
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  // Start both readers before waiting so a full pipe cannot stall the child.
  const stdoutP = spec.stdout === "piped" ? readAll(outputStream(spawned, "stdout"), spawned.stdout) : null;
  const stderrP = spec.stderr === "piped" ? readAll(outputStream(spawned, "stderr"), spawned.stderr) : null;
  return finishOutput(proc, stdoutP, stderrP, signal, onAbort, cleanup);
}

async function readAll(stream: ReadableStream<Uint8Array>, pipe: Pipe | undefined): Promise<Uint8Array> {
  let bytes: Promise<Uint8Array>;
  try {
    bytes = Bun.readableStreamToBytes(stream) as Promise<Uint8Array>;
  } finally {
    // Bun reads its duplicate from here on (see `Pipe.stream()`).
    pipe?.closeRead();
  }
  return plainBytes(await bytes);
}

async function finishOutput(
  proc: Subprocess,
  stdoutP: Promise<Uint8Array> | null,
  stderrP: Promise<Uint8Array> | null,
  signal: AbortSignal | undefined,
  onAbort: (() => void) | undefined,
  cleanup: () => void,
): Promise<CommandOutput> {
  try {
    await proc.exited;
  } finally {
    cleanup();
  }
  const stdout = stdoutP ? await stdoutP : null;
  const stderr = stderrP ? await stderrP : null;
  if (onAbort) signal!.removeEventListener("abort", onAbort);
  const sig = proc.signalCode === null ? null : String(proc.signalCode);
  return makeOutput(makeStatus(proc.exitCode, sig), stdout, stderr);
}

function spawnOutputSync(command: string | URL, options: CommandOptions | undefined): CommandOutput {
  const p = prepare(command, options);
  const o = p.options;
  const spec: SpawnSpec = {
    stdin: o.stdin ?? "null",
    stdout: o.stdout ?? "piped",
    stderr: o.stderr ?? "piped",
    detached: false, // As in `spawnOutput`.
  };
  const cleanup = writeEvalScript(p);
  try {
    return outputThroughPipes(p, spec) ?? outputThroughBun(p, spec);
  } finally {
    cleanup();
  }
}

/** The child's output read from our own pipes; undefined when that is not possible (src/pipe.ts). */
function outputThroughPipes(p: Prepared, spec: SpawnSpec): CommandOutput | undefined {
  if ((spec.stdout !== "piped" && spec.stderr !== "piped") || !canWaitForOutput()) return undefined;
  const pipes = openPipes(spec);
  const { stdout, stderr } = pipes;
  if ((spec.stdout === "piped" && !stdout) || (spec.stderr === "piped" && !stderr) || nearDescriptorLimit()) {
    // (Nearly) out of descriptors: Bun.spawnSync keeps none, and reports when there are too few.
    stdout?.close();
    stderr?.close();
    return undefined;
  }
  const { proc } = bunSpawn(p, spec, pipes);
  const open: Pipe[] = [];
  if (stdout) open[open.length] = stdout;
  if (stderr) open[open.length] = stderr;
  const { output, exitCode, signal } = waitForOutput(proc, open);
  return makeOutput(
    makeStatus(exitCode, signal === null ? null : signalName(signal) ?? String(signal)),
    stdout ? output[0]! : null,
    stderr ? output[stdout ? 1 : 0]! : null,
  );
}

function outputThroughBun(p: Prepared, spec: SpawnSpec): CommandOutput {
  const o = p.options;
  const opts: Record<string, unknown> = {
    cwd: p.cwd,
    env: p.env,
    stdin: bunStdio(spec.stdin, spec.stdin),
    stdout: bunStdio(spec.stdout, spec.stdout),
    stderr: bunStdio(spec.stderr, spec.stderr),
    windowsVerbatimArguments: !!o.windowsRawArguments,
  };
  if (!isWindows) {
    if (o.uid !== undefined) opts.uid = o.uid;
    if (o.gid !== undefined) opts.gid = o.gid;
  }
  let r: Bun.SyncSubprocess<"pipe" | "inherit" | "ignore", "pipe" | "inherit" | "ignore">;
  try {
    // deno-lint-ignore no-explicit-any
    r = Bun.spawnSync(p.cmd, opts as any) as any;
  } catch (err) {
    throw spawnError(err, p);
  }
  const signal = (r as { signalCode?: string | null }).signalCode ?? null;
  return makeOutput(
    makeStatus(r.exitCode, signal),
    spec.stdout === "piped" ? plainBytes(r.stdout as Uint8Array) : null,
    spec.stderr === "piped" ? plainBytes(r.stderr as Uint8Array) : null,
  );
}

export class Command {
  #command: string | URL;
  #options: CommandOptions | undefined;

  constructor(command: string | URL, options?: CommandOptions) {
    this.#command = command;
    this.#options = options;
  }

  output(): Promise<CommandOutput> {
    if (this.#options?.stdin === "piped") {
      throw new TypeError(
        "Piped stdin is not supported for this function, use 'Deno.Command.spawn()' instead",
      );
    }
    return spawnOutput(this.#command, this.#options);
  }

  outputSync(): CommandOutput {
    if (this.#options?.stdin === "piped") {
      throw new TypeError(
        "Piped stdin is not supported for this function, use 'Deno.Command.spawn()' instead",
      );
    }
    return spawnOutputSync(this.#command, this.#options);
  }

  spawn(): ChildProcess {
    return spawnChild(this.#command, this.#options);
  }
}

function withArgs(argsOrOptions: unknown, maybeOptions: CommandOptions | undefined): CommandOptions | undefined {
  if (Array.isArray(argsOrOptions)) {
    const options = maybeOptions ?? {};
    if (options.args !== undefined) {
      throw new TypeError(
        "Passing 'args' in options is not allowed when args are passed as a separate argument",
      );
    }
    return { ...options, args: argsOrOptions };
  }
  return argsOrOptions as CommandOptions | undefined;
}

export function spawn(command: string | URL, argsOrOptions?: string[] | CommandOptions, maybeOptions?: CommandOptions): ChildProcess {
  return new Command(command, withArgs(argsOrOptions, maybeOptions)).spawn();
}

export function spawnAndWait(
  command: string | URL,
  argsOrOptions?: string[] | CommandOptions,
  maybeOptions?: CommandOptions,
): Promise<CommandOutput> {
  return new Command(command, withArgs(argsOrOptions, maybeOptions)).output();
}

export function spawnAndWaitSync(
  command: string | URL,
  argsOrOptions?: string[] | CommandOptions,
  maybeOptions?: CommandOptions,
): CommandOutput {
  return new Command(command, withArgs(argsOrOptions, maybeOptions)).outputSync();
}

export const kill = processKill;

