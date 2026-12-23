/**
 * Process, OS, signals, build, and version APIs.
 *
 * Descriptor rules (measured on Deno 2.9.8, applied in src/deno.ts):
 * `args`, `pid`, `ppid`, `noColor`, `mainModule` are getter accessors whose
 * setter ignores the assignment (`core.propGetterOnly`); `kill` is a lazily
 * loaded accessor whose setter replaces it with a data property; `exitCode`
 * is a non-enumerable, non-configurable accessor.
 */

import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { mapError, NotFound, NotSupported, pathFromURL } from "./errors.ts";
import { dispatchUnloadOnce, isUnderBunTest } from "./globals/events.ts";

const isWindows = process.platform === "win32";

// ---------------------------------------------------------------------------
// args, cwd, chdir, exit, exitCode, pid, ppid, execPath, mainModule

/**
 * What a Worker inherits from the thread that started it. Measured on Deno
 * 2.9.8 (Linux, from source and `deno compile`): a Worker's `Deno.args` is
 * the process's command-line arguments (not the main thread's possibly
 * shifted array; nested Workers alike), `Deno.build.standalone` is the
 * process's, and its namespace has no `mainModule`. The same holds for a
 * node:worker_threads Worker (eval and nested ones too). Bun runs a Worker as
 * `[bun, <worker URL>]` with `Bun.main` the worker's URL (a `blob:` URL for
 * Swamp's Blob Workers, and for an eval worker_threads Worker in a compiled
 * binary), so for Workers created through `globalThis.Worker` buno's Worker
 * patch (src/globals/worker.ts) preloads a `data:` module that defines the
 * state under a registered symbol, ahead of anything else. The symbol stays
 * in place: a second copy of buno in the same Worker (an entry point that
 * bundles its own) reads it too.
 *
 * node:worker_threads threads inherit nothing: buno installs no `Deno` there
 * (Deno does), and a thread that imports `buno/polyfill` itself gets Bun's
 * own `[]` for `Deno.args` (Deno: the process's arguments). Carrying the
 * state there would need node:worker_threads loaded at every startup (see
 * src/globals/worker.ts); it is a documented known difference.
 */
export interface WorkerLaunchState {
  args: string[];
  standalone: boolean;
}

export const WORKER_STATE_KEY = "buno.workerState";

function inheritedState(): WorkerLaunchState | undefined {
  if (Bun.isMainThread) return undefined;
  const s = (globalThis as Record<symbol, unknown>)[Symbol.for(WORKER_STATE_KEY)] as
    | Partial<WorkerLaunchState>
    | undefined;
  if (!s || !Array.isArray(s.args) || typeof s.standalone !== "boolean") return undefined;
  return { args: s.args.map(String), standalone: s.standalone };
}

let launch: WorkerLaunchState | undefined;

/** This thread's launch state, read once: inherited in a Worker, else Bun's own. */
export function launchState(): WorkerLaunchState {
  return (launch ??= inheritedState() ?? { args: Bun.argv.slice(2), standalone: ownStandalone() });
}

let args: string[] | undefined;

/**
 * `Deno.args`: script arguments. In a compiled binary argv[0] is "bun" and
 * argv[1] the virtual entry (B8). One array for the whole process, as in Deno
 * (`Deno.args === Deno.args`, and `Deno.args.shift()` persists). In a Worker
 * it is the thread's own copy of the process's launch arguments (see
 * `WorkerLaunchState`): changes made on one thread reach neither the others
 * nor Workers started later, as in Deno. A thread that inherited nothing
 * (buno's Worker patch not installed) gets Bun's own argv, `[]`.
 */
export function getArgs(): string[] {
  return (args ??= [...launchState().args]);
}

export function cwd(): string {
  try {
    return process.cwd();
  } catch (err) {
    throw mapError(err, "getcwd");
  }
}

export function chdir(directory: string | URL): void {
  const path = pathFromURL(directory);
  try {
    process.chdir(path);
  } catch (err) {
    throw mapError(err, "chdir", path);
  }
}

export function getExitCode(): number {
  const c = process.exitCode;
  if (c === undefined || c === null) return 0;
  return typeof c === "number" ? c : Number(c) || 0;
}

export function setExitCode(value: unknown): void {
  if (typeof value !== "number") {
    throw new TypeError(`Exit code must be a number, got: ${String(value)} (${typeof value})`);
  }
  if (!Number.isInteger(value)) {
    throw new RangeError(`Exit code must be an integer, got: ${value}`);
  }
  process.exitCode = value;
}

/**
 * Bun's native `process.reallyExit`, captured when buno loads, before
 * libraries wrap it (signal-exit, used by ink and restore-cursor, replaces
 * it to run its exit hooks).
 */
const reallyExit = process.reallyExit.bind(process);

/**
 * `Deno.exit(code?)`: sets the exit code when given a number (so `unload`
 * listeners can read and override it), otherwise uses `Deno.exitCode`;
 * dispatches `unload` once; then exits.
 *
 * Like Deno, it does not run node:process `exit` listeners (measured on Deno
 * 2.9.8, Linux, macOS and Windows 11: `process.on("exit")` runs on
 * `process.exit()` and at a natural exit, never on `Deno.exit()`), so
 * signal-exit's hooks do not run either (restore-cursor's cursor-show write,
 * found by scripts/run-swamp-deps.ts). Bun's `process.exit()` emits `exit`, so
 * the main thread ends through the captured native `reallyExit`, which does
 * not. Under `bun test` (the runner owns the exit) and in a Worker,
 * `process.exit()` stays.
 *
 * Known difference, kept: `reallyExit`, like Bun's `process.exit()`, drops
 * `process.stdout.write` / `process.stderr.write` data still queued for a
 * pipe. Measured on Bun 1.4.5 (Linux) with a 2 MB `process.stdout.write`
 * then `Deno.exit(3)` into a slow reader: 65536 bytes arrive (the same with
 * plain `process.exit(3)`), Deno 2.9.8 delivers all 2000001, because its
 * node:process stdout/stderr writes are synchronous. `console.log` and
 * `Deno.stdout.writeSync` deliver everything on both. The queued bytes sit
 * in Bun's native sink (`writableLength` stays 0, `flush` is no method), so
 * nothing here can drain them; write large output with
 * `Deno.stdout.writeSync` (or `console.log`) before `Deno.exit`.
 */
export function exit(code?: number): never {
  // Deno's op takes an i32, so a fractional code is truncated, not rejected.
  if (typeof code === "number") process.exitCode = code | 0;
  dispatchUnloadOnce();
  // Read after `unload`: a listener may have changed Deno.exitCode.
  const final = getExitCode();
  if (Bun.isMainThread && !isUnderBunTest()) reallyExit(final);
  process.exit(final);
}

export function getPid(): number {
  return process.pid;
}

export function getPpid(): number {
  return process.ppid;
}

export function execPath(): string {
  return process.execPath;
}

/**
 * `Deno.mainModule`, main thread only: Deno's Worker namespace has no
 * `mainModule` (src/deno.ts leaves it out there), and in a Worker `Bun.main`
 * is the worker's own URL.
 */
export function getMainModule(): string {
  const main = Bun.main;
  // A URL scheme of two or more characters (`C:\...` is a Windows path).
  if (/^[a-z][a-z0-9+.-]+:/i.test(main)) return main;
  return pathToFileURL(main).href;
}

export function uid(): number | null {
  if (isWindows) return null;
  return process.getuid?.() ?? null;
}

export function gid(): number | null {
  if (isWindows) return null;
  return process.getgid?.() ?? null;
}

export function umask(mask?: number): number {
  if (isWindows) {
    throw new NotSupported("umask is not supported on Windows");
  }
  if (mask === undefined || mask === null) {
    // process.umask() with no argument reads without changing it.
    return process.umask();
  }
  return process.umask(mask);
}

// ---------------------------------------------------------------------------
// Signals

/**
 * Signals deno_signals refuses to bind: signal-hook's FORBIDDEN set, plus
 * SIGKILL and SIGABRT on Windows (ext/signals/lib.rs `is_forbidden`).
 */
const FORBIDDEN_SIGNALS = new Set(
  isWindows ? ["SIGKILL", "SIGABRT"] : ["SIGKILL", "SIGSTOP", "SIGILL", "SIGFPE", "SIGSEGV"],
);

/** deno_signals' Windows table (ext/signals/dict.rs; SIGABRT is the CRT's 22). */
const WINDOWS_SIGNALS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
  SIGBREAK: 21,
  SIGABRT: 22,
  SIGWINCH: 28,
};

/** Signals Deno's Windows `kill` sends (all as TerminateProcess). */
const WINDOWS_KILL_SIGNALS = new Set([2, 3, 9, 15, 22]);

/**
 * Deno's Windows `kill` checks (ext/process/lib.rs): only signals it maps to
 * TerminateProcess, reported by number, then a positive pid.
 */
export function checkWindowsKill(pid: number, signal: number): void {
  if (!isWindows || signal === 0) return;
  if (!WINDOWS_KILL_SIGNALS.has(signal)) throw new TypeError(`Invalid signal: ${signal}`);
  if (pid <= 0) throw new TypeError("Invalid pid");
}

/**
 * The signal to hand Bun for a Windows kill `checkWindowsKill` accepted.
 * libuv terminates for SIGINT, SIGQUIT, SIGKILL and SIGTERM but answers
 * SIGABRT (22) with ENOSYS, while Deno terminates for it too, so SIGABRT is
 * sent as SIGTERM (the same TerminateProcess).
 */
export function windowsKillSignal(signal: number): number {
  return isWindows && signal === 22 ? 15 : signal;
}

/** Aliases deno_signals accepts that `os.constants.signals` may omit. */
const SIGNAL_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  linux: { SIGUNUSED: "SIGSYS", SIGPOLL: "SIGIO", SIGIOT: "SIGABRT" },
  darwin: { SIGIOT: "SIGABRT" },
};

/** Platform signal number for a `Deno.Signal` name, or `undefined` if invalid here. */
export function signalNumber(name: string): number | undefined {
  if (isWindows) return Object.hasOwn(WINDOWS_SIGNALS, name) ? WINDOWS_SIGNALS[name] : undefined;
  const table = os.constants.signals as Record<string, number | undefined>;
  if (Object.hasOwn(table, name)) return table[name];
  const alias = SIGNAL_ALIASES[process.platform]?.[name];
  if (alias && Object.hasOwn(table, alias)) return table[alias];
  return undefined;
}

/** The name `process.on` understands for a (possibly aliased) signal. */
function canonicalSignal(name: string): string {
  if (isWindows) return name;
  const table = os.constants.signals as Record<string, number | undefined>;
  if (Object.hasOwn(table, name)) return name;
  return SIGNAL_ALIASES[process.platform]?.[name] ?? name;
}

/** Signal name for a number (first matching name), used for `ChildProcess.status.signal`. */
// `outputSync()` calls it, so it iterates no arrays (see src/command.ts).
export function signalName(signo: number): string | undefined {
  const table = isWindows ? WINDOWS_SIGNALS : (os.constants.signals as Record<string, number>);
  // Prefer canonical names over aliases (SIGIOT, SIGPOLL, SIGUNUSED).
  const aliases = ["SIGIOT", "SIGPOLL", "SIGUNUSED", "SIGCLD", "SIGINFO", "SIGLOST"];
  let fallback: string | undefined;
  const names = Object.keys(table);
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (table[name] !== signo) continue;
    if (!aliases.includes(name)) return name;
    fallback ??= name;
  }
  return fallback;
}

function checkSignal(signo: unknown): string {
  const name = String(signo);
  if (signalNumber(name) === undefined) {
    throw new TypeError(`Invalid signal: ${name}`);
  }
  return name;
}

function checkListener(listener: unknown): asserts listener is () => void {
  if (typeof listener !== "function") {
    throw new TypeError(`Signal listener must be a function. "${typeof listener}" is given.`);
  }
}

interface SignalData {
  listeners: Set<() => void>;
  handler: (() => void) | undefined;
  event: string;
}

const signalData = new Map<string, SignalData>();

export function addSignalListener(signo: string, listener: () => void): void {
  checkListener(listener);
  const name = checkSignal(signo);
  if (FORBIDDEN_SIGNALS.has(name)) {
    throw new TypeError(`Binding to signal '${name}' is not allowed`);
  }
  let data = signalData.get(name);
  if (!data) {
    data = { listeners: new Set(), handler: undefined, event: canonicalSignal(name) };
    signalData.set(name, data);
  }
  data.listeners.add(listener);
  if (!data.handler) {
    const d = data;
    d.handler = () => {
      for (const l of [...d.listeners]) l();
    };
    process.on(d.event as NodeJS.Signals, d.handler);
  }
}

export function removeSignalListener(signo: string, listener: () => void): void {
  checkListener(listener);
  const name = checkSignal(signo);
  // A signal that cannot be bound has no listeners: Deno returns here too
  // (measured), and throws only from addSignalListener.
  const data = signalData.get(name);
  if (!data) return;
  data.listeners.delete(listener);
  if (data.listeners.size === 0 && data.handler) {
    process.off(data.event as NodeJS.Signals, data.handler);
    data.handler = undefined;
  }
}

/** Removes every bridged signal handler (uninstallDenoGlobal). */
export function removeAllSignalListeners(): void {
  for (const data of signalData.values()) {
    if (data.handler) process.off(data.event as NodeJS.Signals, data.handler);
  }
  signalData.clear();
}

/** nix's `Errno` Display (`ESRCH: No such process`), which Deno uses for kill errors. */
const NIX_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ESRCH: "No such process",
  EPERM: "Operation not permitted",
  EINVAL: "Invalid argument",
};

export function kill(pid: number, signo: string | number = "SIGTERM"): void {
  let signal: number;
  if (typeof signo === "number") {
    signal = signo;
  } else {
    const n = signalNumber(String(signo));
    if (n === undefined) throw new TypeError(`Invalid signal: ${String(signo)}`);
    signal = n;
  }
  checkWindowsKill(pid, signal);
  try {
    process.kill(pid, windowsKillSignal(signal));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (!isWindows && code && NIX_DESCRIPTIONS[code]) {
      const msg = `${code}: ${NIX_DESCRIPTIONS[code]}`;
      if (code === "ESRCH") throw new NotFound(msg);
      if (code === "EINVAL") throw new TypeError(msg);
      const mapped = mapError(err) as Error;
      mapped.message = msg;
      throw mapped;
    }
    if (isWindows && code === "ESRCH") {
      throw new NotFound("The system cannot find the file specified. (os error 2)");
    }
    throw mapError(err);
  }
}

// ---------------------------------------------------------------------------
// OS information

export function hostname(): string {
  return os.hostname();
}

export function osRelease(): string {
  return os.release();
}

export function osUptime(): number {
  return Math.floor(os.uptime());
}

export function loadavg(): number[] {
  return os.loadavg();
}

export interface NetworkInterfaceInfo {
  family: "IPv4" | "IPv6";
  name: string;
  address: string;
  netmask: string;
  scopeid: number | null;
  cidr: string;
  mac: string;
}

export function networkInterfaces(): NetworkInterfaceInfo[] {
  const out: NetworkInterfaceInfo[] = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const e of entries ?? []) {
      const rawFamily = e.family as string | number;
      const family: "IPv4" | "IPv6" = rawFamily === 6 || rawFamily === "IPv6" ? "IPv6" : "IPv4";
      out.push({
        family,
        name,
        address: e.address,
        netmask: e.netmask,
        scopeid: family === "IPv6" ? ((e as { scopeid?: number }).scopeid ?? 0) : null,
        cidr: e.cidr ?? `${e.address}/${prefixLength(e.netmask)}`,
        mac: e.mac,
      });
    }
  }
  return out;
}

function prefixLength(netmask: string): number {
  if (netmask.includes(":")) {
    let bits = 0;
    for (const part of netmask.split(":")) {
      if (!part) continue;
      bits += [...parseInt(part, 16).toString(2)].filter((c) => c === "1").length;
    }
    return bits;
  }
  return netmask
    .split(".")
    .reduce((n, o) => n + [...Number(o).toString(2)].filter((c) => c === "1").length, 0);
}

export function memoryUsage(): { rss: number; heapTotal: number; heapUsed: number; external: number } {
  const m = process.memoryUsage();
  return { rss: m.rss, heapTotal: m.heapTotal, heapUsed: m.heapUsed, external: m.external };
}

export function cpuUsage(): { system: number; user: number } {
  const c = process.cpuUsage();
  return { system: c.system, user: c.user };
}

export interface SystemMemoryInfo {
  total: number;
  free: number;
  available: number;
  buffers: number;
  cached: number;
  swapTotal: number;
  swapFree: number;
}

/**
 * `Deno.systemMemoryInfo()`. Linux mirrors Deno's `sysinfo(2)` +
 * `/proc/meminfo` `MemAvailable` reading (Deno leaves `cached` at 0);
 * elsewhere only `total`/`free`/`available` are known.
 */
export function systemMemoryInfo(): SystemMemoryInfo {
  const info: SystemMemoryInfo = {
    total: os.totalmem(),
    free: os.freemem(),
    available: os.freemem(),
    buffers: 0,
    cached: 0,
    swapTotal: 0,
    swapFree: 0,
  };
  if (process.platform === "linux") {
    try {
      const text = readFileSync("/proc/meminfo", "utf8");
      const kb = (key: string): number | undefined => {
        const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text);
        return m ? Number(m[1]) * 1024 : undefined;
      };
      info.total = kb("MemTotal") ?? info.total;
      info.free = kb("MemFree") ?? info.free;
      info.available = kb("MemAvailable") ?? info.free;
      info.buffers = kb("Buffers") ?? 0;
      info.swapTotal = kb("SwapTotal") ?? 0;
      info.swapFree = kb("SwapFree") ?? 0;
    } catch {
      // keep the os.* values
    }
  }
  return info;
}

// ---------------------------------------------------------------------------
// build, version, noColor

export interface DenoBuild {
  target: string;
  arch: "x86_64" | "aarch64";
  os: "darwin" | "linux" | "android" | "windows" | "freebsd" | "netbsd" | "aix" | "solaris" | "illumos" | "openbsd";
  vendor: string;
  env?: string;
  standalone: boolean;
}

const ARCH: Readonly<Record<string, string>> = { x64: "x86_64", arm64: "aarch64" };
const OS: Readonly<Record<string, string>> = { win32: "windows" };

function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  const arch = ARCH[process.arch] ?? process.arch;
  return existsSync(`/lib/ld-musl-${arch}.so.1`) && !existsSync("/lib64/ld-linux-x86-64.so.2") &&
    !existsSync("/lib/ld-linux-aarch64.so.1");
}

/** True inside a `bun build --compile` binary (B8: the entry lives under /$bunfs/ or B:\~BUN\). */
function ownStandalone(): boolean {
  const main = Bun.main ?? "";
  return main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

/**
 * `Deno.build.standalone`. A Worker inherits the process's: a Blob Worker in
 * a compiled binary has a `blob:` `Bun.main`, not a `/$bunfs/` path.
 */
export function isStandalone(): boolean {
  return launchState().standalone;
}

/** `Deno.build`, in Deno's key order (`env` is present but `undefined` on macOS). */
export function createBuild(): DenoBuild {
  const arch = (ARCH[process.arch] ?? process.arch) as DenoBuild["arch"];
  const osName = (OS[process.platform] ?? process.platform) as DenoBuild["os"];
  let vendor: string;
  let env: string | undefined;
  switch (process.platform) {
    case "darwin":
      vendor = "apple";
      env = undefined;
      break;
    case "win32":
      vendor = "pc";
      env = "msvc";
      break;
    case "linux":
      vendor = "unknown";
      env = isMusl() ? "musl" : "gnu";
      break;
    default:
      vendor = "unknown";
      env = undefined;
  }
  const target = [arch, vendor, osName, env].filter((p) => p !== undefined).join("-");
  // Frozen, as `Deno.build` is.
  return Object.freeze({ target, arch, os: osName, vendor, env, standalone: isStandalone() });
}

export interface DenoVersion {
  deno: string;
  v8: string;
  typescript: string;
}

/** The reference runtime: a clean semver, no buno suffix. */
export const REFERENCE_VERSION: Readonly<DenoVersion> = {
  deno: "2.9.9",
  v8: "15.8.62.23-rusty",
  typescript: "6.0.3",
};

export function createVersion(overrides?: Partial<DenoVersion>): DenoVersion {
  // Frozen, as `Deno.version` is.
  return Object.freeze({ ...REFERENCE_VERSION, ...overrides });
}

/** `NO_COLOR` set and non-empty, read once (Deno reads it at bootstrap). */
const noColorAtStartup = !!process.env.NO_COLOR;

export function getNoColor(): boolean {
  return noColorAtStartup;
}
