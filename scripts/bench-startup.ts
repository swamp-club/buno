#!/usr/bin/env bun
/**
 * Startup overhead of `--preload buno/polyfill`, with a regression budget.
 *
 * 1. Deterministic checks (scripts/lib/startup.ts): the static import graph
 *    of src/polyfill.ts and src/index.ts (builtin allowlist, heavy set, lazy
 *    modules, module-count budget), `require.cache` after the preload, a
 *    positive control, and the top-level imports of a `Bun.build()` bundle.
 * 2. Timing: `bun -e 0` (baseline) and `bun --preload ./src/polyfill.ts
 *    -e 0`, run in pairs in a random order per round after warmup rounds.
 *    The overhead is the per-round delta (polyfill − baseline); its p25 is
 *    compared with `maxOverheadMs` of scripts/startup-budget.json for
 *    `${process.platform}-${process.arch}`. The p25 of paired deltas is
 *    robust to the upward spikes of a busy machine; a run over budget is
 *    measured again, up to `ATTEMPTS` times, and fails only if every attempt
 *    is over.
 *
 * `bun -e ""` is not a baseline: Bun treats an empty `-e` as absent, prints
 * its help and exits 0 without running preloads (measured on Bun 1.4.5), so
 * both variants would take about 1 ms. `-e 0` runs them.
 *
 * Usage:
 *   bun scripts/bench-startup.ts [--check] [--check-timing] [--no-timing]
 *     [--runs N] [--warmup N] [--json <path>] [--record]
 *   --check         exit 1 when a deterministic check fails, or when the
 *                   timing gate fails (the gate applies only under CI=true
 *                   or --check-timing, and only where the budget has an
 *                   entry for this platform; elsewhere timing is reported)
 *   --check-timing  enforce the timing gate outside CI
 *   --no-timing     deterministic checks only
 *   --runs N        measured rounds per attempt (default 30)
 *   --warmup N      discarded rounds before each attempt (default 3)
 *   --json <path>   also write the result there (it is always written to
 *                   .cache/startup/<platform>-<arch>-bun<version>.json)
 *   --record        write this machine's numbers into
 *                   scripts/startup-budget.json, with maxOverheadMs =
 *                   ceil(max(3 × p25, p25 + 20))
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type Budget,
  budgetPath,
  bundleChecks,
  type Check,
  type PlatformBudget,
  readBudget,
  repo,
  runtimeChecks,
  staticChecks,
} from "./lib/startup.ts";

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const intOption = (name: string, fallback: number) => {
  const v = option(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} needs a positive integer, got ${v}`);
  return n;
};
const check = argv.includes("--check");
const record = argv.includes("--record");
const timing = !argv.includes("--no-timing");
const runs = intOption("--runs", 30);
const warmup = intOption("--warmup", 3);
const jsonPath = option("--json");
const key = `${process.platform}-${process.arch}`;
const ATTEMPTS = 3;

const budget = await readBudget();
const platformBudget: PlatformBudget | undefined = budget.platforms[key];
const enforceTiming = check && (process.env.CI === "true" || argv.includes("--check-timing"));

const checks: Check[] = [];
function report(c: Check): void {
  console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${!c.ok && c.detail ? `\n       ${c.detail}` : ""}`);
  checks.push(c);
}
const section = (title: string) => console.log(`\n== ${title}`);

// 1. Deterministic checks ----------------------------------------------------------
section("static import graph");
const statics = staticChecks(budget);
statics.checks.forEach(report);
for (const r of statics.results) {
  console.log(`     ${r.entry}: required on first use: ${r.deferredBuiltins.join(", ") || "none"}`);
}

section("require.cache after --preload ./src/polyfill.ts");
const polyfillModules = statics.results.find((r) => r.entry === "src/polyfill.ts")!.modules;
let runtime: ReturnType<typeof runtimeChecks> | undefined;
try {
  runtime = runtimeChecks(polyfillModules);
  runtime.checks.forEach(report);
} catch (err) {
  report({ name: "runtime probe", ok: false, detail: String(err) });
}

section("Bun.build bundle (also what --compile embeds)");
const bundle = await bundleChecks();
bundle.checks.forEach(report);

// 2. Timing ------------------------------------------------------------------------
interface Attempt {
  baselineMs: number[];
  polyfillMs: number[];
  deltaMs: number[];
}
interface Summary {
  baselineMedianMs: number;
  polyfillMedianMs: number;
  deltaP25Ms: number;
  deltaMedianMs: number;
  deltaP75Ms: number;
  ratio: number;
}

const VARIANTS = {
  baseline: ["-e", "0"],
  polyfill: ["--preload", "./src/polyfill.ts", "-e", "0"],
} as const;

function timeOnce(args: readonly string[]): number {
  const t0 = performance.now();
  const p = Bun.spawnSync([process.execPath, ...args], {
    cwd: repo,
    env: { ...process.env, NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const ms = performance.now() - t0;
  if (p.exitCode !== 0) throw new Error(`bun ${args.join(" ")} exited ${p.exitCode}: ${p.stderr.toString()}`);
  return ms;
}

function measure(): Attempt {
  const a: Attempt = { baselineMs: [], polyfillMs: [], deltaMs: [] };
  for (let round = 0; round < warmup + runs; round++) {
    const order = Math.random() < 0.5 ? (["baseline", "polyfill"] as const) : (["polyfill", "baseline"] as const);
    const ms = { baseline: 0, polyfill: 0 };
    for (const v of order) ms[v] = timeOnce(VARIANTS[v]);
    if (round < warmup) continue; // warms the page cache and Bun's transpiler cache
    a.baselineMs.push(ms.baseline);
    a.polyfillMs.push(ms.polyfill);
    a.deltaMs.push(ms.polyfill - ms.baseline);
  }
  return a;
}

/** Linear-interpolated quantile. */
function quantile(xs: readonly number[], q: number): number {
  const s = [...xs].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}
const round1 = (n: number) => Math.round(n * 10) / 10;

function summarize(a: Attempt): Summary {
  const baselineMedianMs = quantile(a.baselineMs, 0.5);
  const polyfillMedianMs = quantile(a.polyfillMs, 0.5);
  return {
    baselineMedianMs: round1(baselineMedianMs),
    polyfillMedianMs: round1(polyfillMedianMs),
    deltaP25Ms: round1(quantile(a.deltaMs, 0.25)),
    deltaMedianMs: round1(quantile(a.deltaMs, 0.5)),
    deltaP75Ms: round1(quantile(a.deltaMs, 0.75)),
    ratio: Math.round((polyfillMedianMs / baselineMedianMs) * 100) / 100,
  };
}

const attempts: { summary: Summary; samples: Attempt }[] = [];
let timingOk: boolean | undefined;
if (timing) {
  section(`timing: bun -e 0 vs bun --preload ./src/polyfill.ts -e 0 (${key}, bun ${Bun.version})`);
  const max = platformBudget?.maxOverheadMs;
  for (let i = 0; i < ATTEMPTS; i++) {
    let samples: Attempt;
    try {
      samples = measure();
    } catch (err) {
      report({ name: "timing", ok: false, detail: String(err) });
      break;
    }
    const s = summarize(samples);
    attempts.push({ summary: s, samples });
    console.log(
      `     attempt ${i + 1}: baseline median ${s.baselineMedianMs} ms, polyfill median ${s.polyfillMedianMs} ms, ` +
        `overhead p25/median/p75 ${s.deltaP25Ms}/${s.deltaMedianMs}/${s.deltaP75Ms} ms, ratio ${s.ratio} ` +
        `(${runs} paired rounds, ${warmup} warmup)`,
    );
    timingOk = max === undefined || s.deltaP25Ms <= max;
    // Over budget is measured again; under budget, or a record run, is final.
    if (timingOk || record || max === undefined) break;
  }
  const last = attempts.at(-1)?.summary;
  if (platformBudget && platformBudget.bun !== Bun.version) {
    console.log(`     note: the ${key} budget was recorded with bun ${platformBudget.bun}`);
  }
  if (last && max === undefined) {
    console.log(`     no budget for ${key} in scripts/startup-budget.json: timing reported only`);
  } else if (last) {
    const name = `timing: overhead p25 ${last.deltaP25Ms} ms within maxOverheadMs ${max} ` +
      `(recorded ${platformBudget!.recordedOverheadMs} ms on ${platformBudget!.machine})`;
    if (enforceTiming) {
      report({ name, ok: timingOk!, detail: `over budget in all ${attempts.length} attempts` });
    } else {
      console.log(`${timingOk ? "ok  " : "over"} ${name} [not enforced: needs --check and CI=true or --check-timing]`);
    }
  }
}

// 3. Record and report -------------------------------------------------------------
if (record) {
  const s = attempts.at(-1)?.summary;
  if (!s) {
    console.error("--record needs a timing run");
    process.exit(1);
  }
  const entry: PlatformBudget = {
    bun: Bun.version,
    recordedOverheadMs: s.deltaP25Ms,
    recordedMedianOverheadMs: s.deltaMedianMs,
    recordedBaselineMs: s.baselineMedianMs,
    recordedPolyfillMs: s.polyfillMedianMs,
    maxOverheadMs: Math.ceil(Math.max(3 * s.deltaP25Ms, s.deltaP25Ms + 20)),
    recordedAt: new Date().toISOString().slice(0, 10),
    machine: `${cpus()[0]?.model.trim() ?? "unknown CPU"} (${key})`,
  };
  const next: Budget = { ...budget, platforms: { ...budget.platforms, [key]: entry } };
  next.platforms = Object.fromEntries(Object.entries(next.platforms).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(budgetPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`\nrecorded ${key}: ${JSON.stringify(entry)}`);
}

const failed = checks.filter((c) => !c.ok);
const result = {
  platform: key,
  bun: Bun.version,
  date: new Date().toISOString(),
  ok: failed.length === 0,
  timingEnforced: enforceTiming && platformBudget !== undefined,
  budget: platformBudget ?? null,
  checks,
  static: statics.results,
  runtime: runtime ? { loaded: runtime.loaded, control: runtime.control } : null,
  bundle: bundle.imports,
  timing: attempts.map((a) => ({ ...a.summary, samples: a.samples })),
};
const outputs = [join(repo, ".cache", "startup", `${key}-bun${Bun.version}.json`)];
if (jsonPath) outputs.push(resolve(jsonPath));
for (const out of outputs) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
}

console.log(`\n${failed.length === 0 ? "all checks passed" : `${failed.length} check(s) failed`}`);
if (check && failed.length > 0) process.exit(1);
