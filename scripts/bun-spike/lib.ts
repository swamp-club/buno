/**
 * Minimal probe harness for the Bun assumption spike (plan §8.2, rows B1–B15).
 *
 * Each `bNN-*.ts` script calls `row()` once, registers sub-checks with
 * `check()`, and finishes with `await done()`, which prints one machine-readable
 * line (`__SPIKE_RESULT__ {...}`) consumed by `run-all.ts`.
 *
 * Status meanings:
 *   PASS – the assumption held (measured values in `detail`)
 *   FAIL – the assumption did not hold; the row's fallback applies
 *   INFO – an observation with no pass/fail expectation (e.g. "replaces roots")
 *   SKIP – not applicable here (platform, missing tool, no network)
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Status = "PASS" | "FAIL" | "INFO" | "SKIP";

export interface CheckResult {
  name: string;
  status: Status;
  detail?: unknown;
  error?: string;
  ms: number;
}

export interface RowResult {
  id: string;
  title: string;
  checks: CheckResult[];
}

export const RESULT_MARKER = "__SPIKE_RESULT__";

/** Thrown from a check body to mark it skipped. */
export class Skip extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Skip";
  }
}

/** Thrown (or returned via `fail()`) to mark a check failed with detail. */
export class Fail extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = "Fail";
  }
}

/** Return value of a check body that wants a non-PASS status. */
export interface Outcome {
  __outcome: true;
  status: Status;
  detail?: unknown;
}

export const info = (detail?: unknown): Outcome => ({ __outcome: true, status: "INFO", detail });
export const fail = (detail?: unknown): Outcome => ({ __outcome: true, status: "FAIL", detail });
export const pass = (detail?: unknown): Outcome => ({ __outcome: true, status: "PASS", detail });

function isOutcome(v: unknown): v is Outcome {
  return typeof v === "object" && v !== null && (v as Outcome).__outcome === true;
}

let current: RowResult | undefined;
const pending: Promise<void>[] = [];
const cleanups: (() => unknown)[] = [];

export function row(id: string, title: string): void {
  current = { id, title, checks: [] };
}

/**
 * Run one sub-check. The body's return value becomes `detail` (status PASS),
 * unless it returns `info()/fail()/pass()`. Throwing `Skip` → SKIP; any other
 * throw → FAIL with the error message. Checks run sequentially in call order.
 */
export function check(name: string, body: () => unknown | Promise<unknown>, opts: { timeoutMs?: number } = {}): void {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const prev = pending.at(-1) ?? Promise.resolve();
  const p = prev.then(async () => {
    const start = performance.now();
    const rec = (r: Omit<CheckResult, "name" | "ms">) =>
      current!.checks.push({ name, ...r, ms: Math.round(performance.now() - start) });
    try {
      const value = await withTimeout(Promise.resolve().then(body), timeoutMs, `check timed out after ${timeoutMs} ms`);
      if (isOutcome(value)) rec({ status: value.status, detail: value.detail });
      else rec({ status: "PASS", detail: value });
    } catch (e) {
      if (e instanceof Skip) rec({ status: "SKIP", detail: e.message });
      else if (e instanceof Fail) rec({ status: "FAIL", error: e.message, detail: e.detail });
      else rec({ status: "FAIL", error: errMsg(e) });
    }
  });
  pending.push(p);
}

/** Register cleanup to run before the result is printed. */
export function onCleanup(fn: () => unknown): void {
  cleanups.push(fn);
}

export async function done(): Promise<void> {
  if (!current) throw new Error("row() was not called");
  await Promise.all(pending);
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {
      // best effort
    }
  }
  process.stdout.write(`\n${RESULT_MARKER} ${JSON.stringify(current, jsonReplacer)}\n`);
  // Probes open servers/sockets/workers; don't let a stray handle hang the run.
  process.exit(0);
}

function jsonReplacer(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return `${v}n`;
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (v instanceof Uint8Array) return `Uint8Array(${v.byteLength})`;
  return v;
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    return `${e.name}: ${e.message}${code !== undefined ? ` [code=${String(code)}]` : ""}`;
  }
  return String(e);
}

export function assert(cond: unknown, message: string, detail?: unknown): asserts cond {
  if (!cond) throw new Fail(message, detail);
}

export function skipUnless(cond: boolean, reason: string): void {
  if (!cond) throw new Skip(reason);
}

export const platform = {
  linux: process.platform === "linux",
  darwin: process.platform === "darwin",
  windows: process.platform === "win32",
};

export function skipUnlessPlatform(...p: NodeJS.Platform[]): void {
  if (!p.includes(process.platform)) throw new Skip(`platform: requires ${p.join("/")}, running ${process.platform}`);
}

/** A fresh temp directory removed at the end of the script. */
export function tmpDir(prefix = "bun-spike-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr !== "object" || addr === null) return reject(new Error("no address"));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

export async function withTimeout<T>(p: Promise<T>, ms: number, message = `timed out after ${ms} ms`): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RunResult {
  exitCode: number | null;
  signalCode: string | number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

/** Run a command, capture output, kill it after `timeoutMs`. */
export async function run(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number; stdin?: string } = {},
): Promise<RunResult> {
  const start = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env ? (Object.fromEntries(Object.entries(opts.env).filter(([, v]) => v !== undefined)) as Record<string, string>) : undefined,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs ?? 30_000);
  const output = captureOutput(proc);
  await proc.exited;
  clearTimeout(timer);
  const [stdout, stderr] = await drainOutput(output);
  return {
    exitCode: proc.exitCode,
    signalCode: proc.signalCode,
    stdout,
    stderr,
    timedOut,
    ms: Math.round(performance.now() - start),
  };
}

/** A child's stdout/stderr, read as it arrives so that what was read survives an abandoned wait. */
export interface CapturedOutput {
  done: Promise<unknown>;
  text(): [string, string];
}

/** Start reading a piped child's stdout and stderr right away (so a full pipe never blocks the child). */
export function captureOutput(proc: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> }): CapturedOutput {
  const collect = (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    const state = { text: "" };
    const done = (async () => {
      for await (const chunk of stream) state.text += decoder.decode(chunk, { stream: true });
      state.text += decoder.decode();
    })();
    return { state, done };
  };
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);
  return { done: Promise.all([out.done, err.done]), text: () => [out.state.text, err.state.text] };
}

/**
 * Wait for a child's captured output after it exited. A descendant that inherited the pipes can hold
 * them open past the child's exit (or SIGKILL), so the wait is bounded instead of hanging the run;
 * on timeout the output read so far is returned, with a note appended to stderr.
 */
export async function drainOutput(output: CapturedOutput, graceMs = 5_000): Promise<[string, string]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), graceMs);
  });
  try {
    const winner = await Promise.race([output.done.then(() => "done" as const, () => "done" as const), timedOut]);
    const [stdout, stderr] = output.text();
    if (winner === "done") return [stdout, stderr];
    return [stdout, `${stderr}\n(output truncated: pipes still open ${graceMs} ms after exit, held by a descendant)`];
  } finally {
    clearTimeout(timer);
  }
}

/** Run a TypeScript/JS file (or `-e` code) with the current bun binary. */
export function runBun(args: string[], opts: Parameters<typeof run>[1] = {}): Promise<RunResult> {
  return run([process.execPath, ...args], opts);
}

/** Write `source` to a temp file and run it with bun. */
export async function runBunScript(source: string, opts: Parameters<typeof run>[1] & { dir?: string; name?: string; args?: string[] } = {}): Promise<RunResult> {
  const dir = opts.dir ?? tmpDir();
  const file = join(dir, opts.name ?? `child-${Math.random().toString(36).slice(2)}.ts`);
  await Bun.write(file, source);
  return runBun([file, ...(opts.args ?? [])], { cwd: opts.cwd ?? dir, ...opts });
}

export function which(bin: string): string | null {
  return Bun.which(bin);
}

export const repoRoot = join(import.meta.dir, "..", "..");

/**
 * Throwaway TLS fixtures: a test CA and a localhost leaf it signs. They are
 * generated with `openssl` on first use into the git-ignored `.cache/`, so no
 * private key is ever committed.
 */
const tlsDir = join(repoRoot, ".cache", "bun-spike", "tls");
export const fixtures = {
  caCert: join(tlsDir, "ca.pem"),
  cert: join(tlsDir, "localhost.pem"),
  key: join(tlsDir, "localhost-key.pem"),
};

function ensureTlsFixtures(): void {
  if (Object.values(fixtures).every((p) => existsSync(p))) return;
  const openssl = Bun.which("openssl");
  if (!openssl) throw new Error("openssl not found on PATH: the spike needs it to generate its TLS fixtures");
  mkdirSync(join(tlsDir, ".."), { recursive: true });
  const stage = mkdtempSync(join(tlsDir, "..", "tls-"));
  const openSsl = (args: string[]) => {
    const r = Bun.spawnSync([openssl, ...args], { cwd: stage, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr.toString().trim()}`);
  };
  try {
    openSsl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=buno bun-spike test CA",
      "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      "-keyout", "ca-key.pem", "-out", "ca.pem"]);
    openSsl(["req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "localhost-key.pem", "-out", "localhost.csr"]);
    writeFileSync(join(stage, "localhost.ext"), [
      "basicConstraints=CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
      "",
    ].join("\n"));
    openSsl(["x509", "-req", "-in", "localhost.csr", "-CA", "ca.pem", "-CAkey", "ca-key.pem", "-CAcreateserial",
      "-days", "3650", "-extfile", "localhost.ext", "-out", "localhost.pem"]);
    rmSync(tlsDir, { recursive: true, force: true });
    renameSync(stage, tlsDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function readFixture(path: string): Promise<string> {
  ensureTlsFixtures();
  return await Bun.file(path).text();
}

/** True if an outbound HTTPS request to a well-known host succeeds. */
export async function hasNetwork(url = "https://example.com/"): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    return true;
  } catch {
    return false;
  }
}
