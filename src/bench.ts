/**
 * Opt-in `Deno.bench` runner (Bun has no bench API). `Deno.bench` is a no-op
 * until `enableBenchRegistration()` installs the registry that src/test.ts's
 * `bench` forwards to; `scripts/bench.ts` does that, imports the bench files
 * and calls `runBenchmarks()`. Not loaded by the polyfill.
 *
 * Ported from Deno 2.9.8 (cli/js/40_bench.js, cli/tools/bench/):
 * - overloads and validation messages;
 * - `BenchContext` (`name`, `origin`, `start()`, `end()`) and its misuse
 *   errors;
 * - the measurement loop: a warmup of at least 10 ms, then at least `n`
 *   iterations (default 10) within a 10 ms budget when `n` is set, else
 *   500 ms; functions averaging under 10 µs are timed in batches of 10,000,
 *   where `start()`/`end()` become no-ops (with Deno's warning). Deno
 *   overwrites the definition's `warmup` field before measuring, so the
 *   option has no effect there; it has none here either;
 * - selection: with any `only` bench in a file, only those run and the run
 *   fails with `Bench failed because the "only" option was used`; `ignore`d
 *   benches never run; ungrouped benches run before grouped ones, groups in
 *   first-seen order; any failure fails the run with `Bench failed`;
 * - a console report shaped like Deno's (mitata) table, group summaries
 *   relative to the `baseline` (or the fastest), and `--json` output with
 *   Deno's schema (version 1).
 * Differences: all files run in one process (Deno gives each its own
 * isolate); `permissions` is accepted and ignored. Console output from a
 * bench is prefixed with its name, and dropped under `--json` (as Deno's
 * JSON reporter drops it), so the JSON is all the sink receives.
 */

import { Console } from "node:console";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { cpus } from "node:os";
import { BENCH_REGISTRY } from "./test.ts";

export interface BenchDescription {
  id: number;
  name: string;
  fn: (b: BenchContext) => unknown;
  origin: string;
  async: boolean;
  ignore: boolean;
  only: boolean;
  baseline: boolean;
  group?: string;
  n?: number;
  warmup?: unknown;
  sanitizeExit: boolean;
  permissions: unknown;
}

export interface BenchContext {
  readonly name: string;
  readonly origin: string;
  start(): void;
  end(): void;
}

export interface BenchStats {
  n: number;
  min: number;
  max: number;
  avg: number;
  p75: number;
  p99: number;
  p995: number;
  p999: number;
  highPrecision: boolean;
  usedExplicitTimers: boolean;
}

export type BenchResult = { ok: BenchStats } | { failed: { name: string; message: string; stack: string } };

// deno-lint-ignore no-explicit-any
type AnyRecord = Record<string, any>;

let nextId = 1;
let currentOrigin = "";
let registered: BenchDescription[] = [];

/** Makes `Deno.bench` register into this runner. */
export function enableBenchRegistration(): void {
  (globalThis as Record<symbol, unknown>)[BENCH_REGISTRY] = (args: unknown[]) => register(args[0], args[1], args[2]);
}

export function disableBenchRegistration(): void {
  delete (globalThis as Record<symbol, unknown>)[BENCH_REGISTRY];
}

/** Sets the origin reported for benches registered from now on and clears earlier registrations. */
export function beginFile(origin: string): void {
  currentOrigin = origin;
  registered = [];
}

export function takeRegistered(): BenchDescription[] {
  const out = registered;
  registered = [];
  return out;
}

const AsyncFunction = (async () => {}).constructor;

function register(nameOrFnOrOptions: unknown, optionsOrFn: unknown, maybeFn: unknown): void {
  const defaults = { ignore: false, baseline: false, only: false, sanitizeExit: true, permissions: null };
  let desc: AnyRecord;
  if (typeof nameOrFnOrOptions === "string") {
    if (!nameOrFnOrOptions) throw new TypeError("The bench name can't be empty");
    if (typeof optionsOrFn === "function") {
      desc = { fn: optionsOrFn, name: nameOrFnOrOptions, ...defaults };
    } else {
      if (!maybeFn || typeof maybeFn !== "function") throw new TypeError("Missing bench function");
      const opts = optionsOrFn as AnyRecord;
      if (opts.fn != undefined) {
        throw new TypeError(
          "Unexpected 'fn' field in options, bench function is already provided as the third argument",
        );
      }
      if (opts.name != undefined) {
        throw new TypeError(
          "Unexpected 'name' field in options, bench name is already provided as the first argument",
        );
      }
      desc = { ...defaults, ...opts, fn: maybeFn, name: nameOrFnOrOptions };
    }
  } else if (typeof nameOrFnOrOptions === "function") {
    if (!nameOrFnOrOptions.name) throw new TypeError("The bench function must have a name");
    if (optionsOrFn != undefined) throw new TypeError("Unexpected second argument to Deno.bench()");
    if (maybeFn != undefined) throw new TypeError("Unexpected third argument to Deno.bench()");
    desc = { ...defaults, fn: nameOrFnOrOptions, name: nameOrFnOrOptions.name };
  } else {
    const def = nameOrFnOrOptions as AnyRecord;
    let fn: unknown;
    let name: unknown;
    if (typeof optionsOrFn === "function") {
      fn = optionsOrFn;
      if (def.fn != undefined) {
        throw new TypeError(
          "Unexpected 'fn' field in options, bench function is already provided as the second argument",
        );
      }
      name = def.name ?? (fn as { name: string }).name;
    } else {
      if (!def.fn || typeof def.fn !== "function") {
        throw new TypeError("Expected 'fn' field in the first argument to be a bench function");
      }
      fn = def.fn;
      name = def.name ?? def.fn.name;
    }
    if (!name) throw new TypeError("The bench name can't be empty");
    desc = { ...defaults, ...def, fn, name };
  }
  desc.async = desc.fn.constructor === AsyncFunction;
  // Deno sets `warmup = false` here (it marks its internal warmup bench),
  // overwriting the definition's `warmup`.
  desc.warmup = false;
  desc.name = escapeName(desc.name);
  desc.id = nextId++;
  desc.origin = currentOrigin;
  registered.push(desc as BenchDescription);
}

/** Deno's `escapeName` (cli/js/40_test_common.js). */
function escapeName(name: string): string {
  let escaped = "";
  let last = 0;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      const esc = ({ 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r" } as Record<number, string>)[code] ??
        `\\x${code.toString(16).padStart(2, "0")}`;
      escaped += name.slice(last, i) + esc;
      last = i + 1;
    }
  }
  return last === 0 ? name : escaped + name.slice(last);
}

// ---------------------------------------------------------------------------
// Measurement (cli/js/40_bench.js `benchMeasure`)

const benchNow = (): number => Bun.nanoseconds();
const allMaxLength = 10_000_000;
const lowPrecisionThresholdInNs = 1e4;

let currentBenchId: number | null = null;
let explicitStart: number | null = null;
let explicitEnd: number | null = null;

function createBenchContext(desc: BenchDescription): BenchContext & AnyRecord {
  return {
    [Symbol.toStringTag]: "BenchContext",
    name: desc.name,
    origin: desc.origin,
    start() {
      if (currentBenchId !== desc.id) {
        throw new TypeError("The benchmark which this context belongs to is not being executed");
      }
      if (explicitStart != null) throw new TypeError("BenchContext::start() has already been invoked");
      explicitStart = benchNow();
    },
    end() {
      const end = benchNow();
      if (currentBenchId !== desc.id) {
        throw new TypeError("The benchmark which this context belongs to is not being executed");
      }
      if (explicitEnd != null) throw new TypeError("BenchContext::end() has already been invoked");
      explicitEnd = end;
    },
  };
}

async function measure(
  desc: Pick<BenchDescription, "fn" | "async" | "n" | "warmup">,
  context: AnyRecord,
): Promise<BenchStats> {
  const fn = desc.fn as (c: unknown) => unknown;
  let n = 0;
  let avg = 0;
  let wavg = 0;
  let usedExplicitTimers = false;
  let min = Infinity;
  let max = -Infinity;
  const all: number[] = [];

  // Warmup. `desc.warmup` is `false` for user benches (see register), which
  // compares `>= 0` and decrements as 0: the 10 ms budget alone applies.
  let c = 0;
  let iterations = Number((desc.warmup as number) >= 0 ? desc.warmup : 20);
  let budget = 10 * 1e6;
  while (budget > 0 || iterations-- > 0) {
    const t1 = benchNow();
    if (desc.async) await fn(context);
    else fn(context);
    const total = benchNow() - t1;
    if (explicitStart !== null) {
      explicitStart = null;
      usedExplicitTimers = true;
    }
    if (explicitEnd !== null) {
      explicitEnd = null;
      usedExplicitTimers = true;
    }
    c++;
    wavg += total;
    budget -= total;
  }
  wavg /= c;

  const userN = desc.n as number;
  iterations = userN > 0 ? userN : 10;
  budget = userN > 0 ? 10 * 1e6 : 500 * 1e6;

  if (wavg > lowPrecisionThresholdInNs) {
    while (budget > 0 || iterations-- > 0) {
      const t1 = benchNow();
      if (desc.async) await fn(context);
      else fn(context);
      const t2 = benchNow();
      const total = t2 - t1;
      let measured = total;
      if (explicitStart !== null) {
        measured -= explicitStart - t1;
        explicitStart = null;
      }
      if (explicitEnd !== null) {
        measured -= t2 - explicitEnd;
        explicitEnd = null;
      }
      if (n < allMaxLength) all.push(measured);
      n++;
      avg += measured;
      budget -= total;
      if (measured < min) min = measured;
      if (measured > max) max = measured;
    }
  } else {
    context.start = function start() {};
    context.end = function end() {};
    iterations = Math.max(Math.ceil(iterations / lowPrecisionThresholdInNs), 10);
    while (budget > 0 || iterations-- > 0) {
      const t1 = benchNow();
      for (let i = 0; i < lowPrecisionThresholdInNs; i++) {
        if (desc.async) {
          await fn(context);
          explicitStart = null;
          explicitEnd = null;
        } else {
          fn(context);
        }
      }
      const iterationTime = (benchNow() - t1) / lowPrecisionThresholdInNs;
      if (n < allMaxLength) all.push(iterationTime);
      n++;
      avg += iterationTime;
      if (iterationTime < min) min = iterationTime;
      if (iterationTime > max) max = iterationTime;
      budget -= iterationTime * lowPrecisionThresholdInNs;
    }
  }

  all.sort((a, b) => a - b);
  const len = all.length;
  const highPrecision = wavg > lowPrecisionThresholdInNs;
  return {
    n,
    min,
    max,
    avg: !highPrecision ? avg / n : Math.ceil(avg / n),
    p75: all[Math.ceil(len * 0.75) - 1]!,
    p99: all[Math.ceil(len * 0.99) - 1]!,
    p995: all[Math.ceil(len * 0.995) - 1]!,
    p999: all[Math.ceil(len * 0.999) - 1]!,
    highPrecision,
    usedExplicitTimers,
  };
}

interface DenoLike {
  exit: (code?: number) => never;
  exitCode: number;
}

/** Runs one benchmark (Deno's `wrapBenchmark`). */
async function runOne(desc: BenchDescription, write: (s: string) => void): Promise<BenchResult> {
  const originalConsole = globalThis.console;
  const deno = (globalThis as { Deno?: DenoLike }).Deno;
  const exitDescriptor = deno ? Object.getOwnPropertyDescriptor(deno, "exit") : undefined;
  currentBenchId = desc.id;
  try {
    globalThis.console = prefixedConsole(desc.name, write) as unknown as typeof globalThis.console;
    if (desc.sanitizeExit && deno) {
      Object.defineProperty(deno, "exit", {
        value: (code?: number) => {
          throw new Error(`Bench attempted to exit with exit code: ${code ?? deno.exitCode}`);
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return { ok: await measure(desc, createBenchContext(desc)) };
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    return { failed: { name: e.name, message: e.message, stack: e.stack ?? String(e) } };
  } finally {
    globalThis.console = originalConsole;
    if (deno && exitDescriptor) Object.defineProperty(deno, "exit", exitDescriptor);
    currentBenchId = null;
    explicitStart = null;
    explicitEnd = null;
  }
}

/** A console whose output lines are prefixed with the bench name, like Deno's reporter. */
function prefixedConsole(name: string, write: (s: string) => void): Console {
  const stream = new Writable({
    write(chunk, _enc, cb) {
      write(`${name}: ${chunk}`);
      cb();
    },
  });
  return new Console({ stdout: stream, stderr: stream });
}

// ---------------------------------------------------------------------------
// Selection and reporting (cli/tools/bench/mod.rs, reporters.rs, mitata.rs)

export interface RunOptions {
  /** Substring, or `/regex/`, matched against bench names (`--filter`). */
  filter?: string;
  json?: boolean;
  /** Output sink (default: stdout). */
  write?: (s: string) => void;
}

export interface FileResult {
  origin: string;
  /** Load error (Deno's "uncaught error"), if the module failed to import. */
  error?: unknown;
  usedOnly: boolean;
  results: { desc: BenchDescription; result: BenchResult }[];
}

export interface RunReport {
  files: FileResult[];
  failed: number;
  usedOnly: boolean;
  /** Process exit code Deno would use: 1 on any failure or `only`. */
  exitCode: number;
  /** Deno's final error line, if any. */
  error?: string;
}

function makeFilter(filter: string | undefined): (name: string) => boolean {
  if (!filter) return () => true;
  if (filter.length > 1 && filter.startsWith("/") && filter.endsWith("/")) {
    const re = new RegExp(filter.slice(1, -1));
    return (name) => re.test(name);
  }
  return (name) => name.includes(filter);
}

/** Selects and orders a file's benches as `deno bench` does. */
export function planBenches(
  benches: BenchDescription[],
  filter?: string,
): { benches: BenchDescription[]; usedOnly: boolean } {
  const only = benches.filter((d) => d.only);
  const usedOnly = only.length > 0;
  const include = makeFilter(filter);
  const selected = (usedOnly ? only : benches.filter((d) => !d.only)).filter((d) => include(d.name) && !d.ignore);
  const groups: (string | undefined)[] = [undefined];
  for (const d of selected) if (!groups.includes(d.group)) groups.push(d.group);
  const ordered = selected
    .map((d, i) => ({ d, i }))
    .sort((a, b) => groups.indexOf(a.d.group) - groups.indexOf(b.d.group) || a.i - b.i)
    .map(({ d }) => d);
  return { benches: ordered, usedOnly };
}

/**
 * Imports each file (absolute paths) and runs its benches, reporting as it
 * goes. Registration must be enabled and `Deno` installed by the caller.
 */
export async function runBenchmarks(files: string[], options: RunOptions = {}): Promise<RunReport> {
  const write = options.write ?? ((s: string) => process.stdout.write(s));
  const reporter = options.json ? new JsonReporter(write) : new ConsoleReporter(write);
  const benchOutput = options.json ? () => {} : write;
  const report: RunReport = { files: [], failed: 0, usedOnly: false, exitCode: 0 };
  enableBenchRegistration();

  for (const file of files) {
    const origin = pathToFileURL(file).href;
    beginFile(origin);
    const fileResult: FileResult = { origin, usedOnly: false, results: [] };
    report.files.push(fileResult);
    try {
      await import(file);
    } catch (error) {
      fileResult.error = error;
      report.failed++;
      reporter.uncaughtError(origin, error);
      takeRegistered();
      continue;
    }
    const plan = planBenches(takeRegistered(), options.filter);
    fileResult.usedOnly = plan.usedOnly;
    if (plan.usedOnly) report.usedOnly = true;
    reporter.plan(origin, plan.benches.map((d) => d.name));

    // Deno's internal "<warmup>" bench: an empty function measured first.
    await measure({ fn: function warmup() {}, async: false, n: undefined, warmup: true }, {});

    for (const desc of plan.benches) {
      reporter.wait(desc);
      const result = await runOne(desc, benchOutput);
      if ("failed" in result) report.failed++;
      fileResult.results.push({ desc, result });
      reporter.result(desc, result);
    }
  }
  reporter.end();

  if (report.usedOnly) {
    report.error = 'Bench failed because the "only" option was used';
  } else if (report.failed > 0) {
    report.error = "Bench failed";
  }
  report.exitCode = report.error ? 1 : 0;
  return report;
}

interface Reporter {
  plan(origin: string, names: string[]): void;
  wait(desc: BenchDescription): void;
  result(desc: BenchDescription, result: BenchResult): void;
  uncaughtError(origin: string, error: unknown): void;
  end(): void;
}

class JsonReporter implements Reporter {
  benches: AnyRecord[] = [];

  constructor(private write: (s: string) => void) {}

  plan(): void {}
  wait(): void {}
  uncaughtError(): void {}
  result(desc: BenchDescription, result: BenchResult): void {
    this.benches.push({
      origin: desc.origin,
      group: desc.group ?? null,
      name: desc.name,
      baseline: desc.baseline,
      results: [result],
    });
  }
  end(): void {
    const out = { version: 1, runtime: runtimeName(), cpu: cpuName(), benches: this.benches };
    this.write(`${JSON.stringify(out, null, 2)}\n`);
  }
}

function runtimeName(): string {
  return `Bun/${Bun.version} ${process.platform}-${process.arch} (buno)`;
}

function cpuName(): string {
  return cpus()[0]?.model?.trim() || "unknown";
}

interface GroupMeasurement {
  name: string;
  baseline: boolean;
  stats: BenchStats;
}

class ConsoleReporter implements Reporter {
  first = true;
  size = 11;
  group: string | undefined;
  hasGroup = false;
  baseline = false;
  measurements: GroupMeasurement[] = [];
  planned = false;

  constructor(private write: (s: string) => void) {}

  private line(s = ""): void {
    this.write(`${s}\n`);
  }

  plan(origin: string, names: string[]): void {
    this.groupSummary();
    this.group = undefined;
    this.hasGroup = false;
    this.baseline = false;
    this.measurements = [];
    this.planned = true;
    this.size = 2 + Math.max(9, ...names.map((n) => n.length));
    if (this.first) {
      this.first = false;
      this.line(`    CPU | ${cpuName()}`);
      this.line(`Runtime | ${runtimeName()}`);
      this.line();
    } else {
      this.line();
    }
    this.line(origin);
    this.line();
    this.line(this.header());
    this.line(this.br());
  }

  wait(desc: BenchDescription): void {
    if (desc.group === undefined) return;
    if (!this.hasGroup || desc.group !== this.group) {
      this.groupSummary();
      this.line(`group ${desc.group}`);
    }
    this.group = desc.group;
    this.hasGroup = true;
  }

  result(desc: BenchDescription, result: BenchResult): void {
    if ("ok" in result) {
      const stats = result.ok;
      let baseline = desc.baseline;
      if (baseline && !this.baseline) this.baseline = true;
      else baseline = false;
      this.line(this.row(desc.name, stats));
      if (!stats.highPrecision && stats.usedExplicitTimers) {
        this.line(
          `Warning: start() and end() calls in "${desc.name}" are ignored because it averages less\nthan 10µs per iteration. Remove them for better results.`,
        );
      }
      this.measurements.push({ name: desc.name, baseline, stats });
    } else {
      this.line(`${desc.name.padEnd(this.size)} error: ${result.failed.stack}`);
    }
  }

  uncaughtError(origin: string, error: unknown): void {
    const text = error instanceof Error ? (error.stack ?? String(error)) : String(error);
    this.line(`error: ${text}`);
    this.line(
      `This error was not caught from a benchmark and caused the bench runner to fail on the referenced module (${origin}).`,
    );
    this.line("It most likely originated from a dangling promise, event/timeout handler or top-level code.");
    this.line();
  }

  end(): void {
    this.groupSummary();
  }

  private groupSummary(): void {
    if (!this.planned) return;
    if (this.measurements.length >= 2 && (this.hasGroup || this.baseline)) {
      this.line();
      this.line(summary(this.measurements));
    }
    this.line();
    this.baseline = false;
    this.measurements = [];
  }

  private header(): string {
    return `| ${"benchmark".padEnd(this.size)} | ${"time/iter (avg)".padEnd(15)} | ${"iter/s".padStart(13)} | ${
      center("(min … max)", 21)
    } | ${"p75".padStart(8)} | ${"p99".padStart(8)} | ${"p995".padStart(8)} |`;
  }

  private br(): string {
    return `| ${"-".repeat(this.size)} | ${"-".repeat(15)} | ${"-".repeat(13)} | ${"-".repeat(21)} | ${"-".repeat(8)} | ${
      "-".repeat(8)
    } | ${"-".repeat(8)} |`;
  }

  private row(name: string, s: BenchStats): string {
    return `| ${name.padEnd(this.size)} | ${fmtDuration(s.avg).padStart(15)} | ${avgToIterPerS(s.avg).padStart(13)} | (${
      fmtDuration(s.min).padStart(8)
    } … ${fmtDuration(s.max).padStart(8)}) | ${fmtDuration(s.p75).padStart(8)} | ${fmtDuration(s.p99).padStart(8)} | ${
      fmtDuration(s.p995).padStart(8)
    } |`;
  }
}

function center(s: string, width: number): string {
  const total = Math.max(0, width - [...s].length);
  const left = Math.floor(total / 2);
  return " ".repeat(left) + s + " ".repeat(total - left);
}

function summary(measurements: GroupMeasurement[]): string {
  const sorted = [...measurements].sort((a, b) => a.stats.avg - b.stats.avg);
  const baseline = sorted.find((b) => b.baseline) ?? sorted[0]!;
  let s = `summary\n  ${baseline.name}`;
  for (const b of sorted) {
    if (b === baseline) continue;
    const faster = b.stats.avg >= baseline.stats.avg;
    const x = precision(faster ? b.stats.avg / baseline.stats.avg : baseline.stats.avg / b.stats.avg, 4);
    const diff = (x > 1000 ? x.toFixed(0) : x.toFixed(2)).padStart(9);
    s += `\n${diff}x ${faster ? "faster" : "slower"} than ${b.name}`;
  }
  return s;
}

function precision(x: number, decimals: number): number {
  if (x === 0 || decimals === 0) return 0;
  const shift = decimals - Math.ceil(Math.log10(Math.abs(x)));
  const factor = 10 ** shift;
  return Math.round(x * factor) / factor;
}

/** mitata's `avg_to_iter_per_s`. */
export function avgToIterPerS(time: number): string {
  const ips = precision(1e9 / time, 4);
  let whole = Math.floor(ips);
  let frac = Math.round((ips - Math.floor(ips)) * 10);
  if (frac === 10) {
    whole += 1;
    frac = 0;
  }
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return grouped.length >= 4 ? grouped : `${grouped}.${frac}`;
}

/** mitata's `fmt_duration` (input in nanoseconds). */
export function fmtDuration(time: number): string {
  if (time < 1) return `${(time * 1e3).toFixed(1)} ps`;
  if (time < 1e3) return `${time.toFixed(1)} ns`;
  if (time < 1e6) return `${(time / 1e3).toFixed(1)} µs`;
  if (time < 1e9) return `${(time / 1e6).toFixed(1)} ms`;
  if (time < 1e12) return `${(time / 1e9).toFixed(1)} s`;
  if (time < 36e11) return `${(time / 60e9).toFixed(1)} m`;
  return `${(time / 36e11).toFixed(1)} h`;
}
