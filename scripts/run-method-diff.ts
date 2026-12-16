#!/usr/bin/env bun
/**
 * Method sweep for one Swamp extension (or a Swamp repo of pulled ones):
 * every method of every model runs, offline, under Deno and under Bun with
 * buno, and the outcomes are compared method by method.
 *
 * Three runs of each method (scripts/method-child.ts, same code everywhere):
 *   deno          Swamp's own bundle (.swamp/bundles, what `swamp extension
 *                 pull` installs and Swamp on Deno loads) under Deno: the reference
 *   bun-prebuilt  the same bundle under Bun with buno: a difference from
 *                 `deno` is buno's runtime
 *   bun-built     buno's Bun.build() bundle (run-swamp-extension.ts
 *                 --bundle-only) under Bun with buno: a difference from
 *                 `bun-prebuilt` is buno's bundling
 *
 * 1. Bundles every entry with `run-swamp-extension.ts --bundle-only`
 *    (dependencies already in --cache-dir, from `--prepare-only`).
 * 2. Plans: loads the bundles once (Swamp's under Deno when the pull has
 *    them, else buno's under Bun) and generates each method's inputs and the
 *    model's global arguments from their schemas
 *    (scripts/lib/method-diff.ts sampleFromSchema). The same plan goes to
 *    all three runs.
 * 3. Runs the three, in parallel, each in its own copy of the repo with its
 *    own HOME and TMPDIR. A method gets --method-timeout seconds; a child
 *    that exits or hangs during one is restarted after it.
 * 4. Judges each method (scripts/lib/method-diff.ts judge): same, runtime,
 *    bundling, differs or no-reference, with a level (soft: only messages or
 *    data values differ; hard: outcomes, error kinds, what was written).
 *
 * Every step that runs extension code (bundling, for Bun macros, and the
 * children) runs in the bubblewrap sandbox: no network (so no method reaches
 * a real service; methods that need one fail alike everywhere, which still
 * compares their error handling), no home directory, only the work
 * directory writable. --no-sandbox runs them directly: only for extensions
 * you trust.
 *
 * Usage:
 *   bun scripts/run-method-diff.ts <path> --cache-dir <dir> [--work-dir <dir>] [--deno <bin>]
 *     [--method-timeout <s>] [--budget <s>] [--no-sandbox] [--json]
 */

import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ChildJob, PlanItem } from "./method-child.ts";
import { removeBestEffort } from "./lib/fs_retry.ts";
import { type Attribution, compareOutcomes, judge, type Level, maskMessage, type MethodOutcome, type Verdict } from "./lib/method-diff.ts";
import { bwrapAvailable, sandboxCommand } from "./lib/sandbox.ts";

const REPO = resolve(import.meta.dir, "..");
const RUNNER = join(REPO, "scripts", "run-swamp-extension.ts");
const CHILD = join(REPO, "scripts", "method-child.ts");
const POLYFILL = join(REPO, "src", "polyfill.ts");

export const VARIANTS = ["deno", "bun-prebuilt", "bun-built"] as const;
export type Variant = (typeof VARIANTS)[number];

interface LoadRecord {
  bundle: string;
  ok: boolean;
  error?: string;
  types?: string[];
  /** A bundle without an extension export: skipped, as Swamp skips helper modules. */
  helper?: boolean;
}

export interface ItemReport {
  type: string;
  method: string;
  methodKind?: string;
  inputsValid: boolean | null;
  globalArgsValid: boolean | null;
  attribution: Attribution;
  level: Level;
  fields: string[];
  /** One line per run: outcome, error kind and masked message. */
  brief: Partial<Record<Variant, string>>;
  /** The full outcomes, for a method whose runs differ. */
  outcomes?: Partial<Record<Variant, MethodOutcome>>;
}

export interface MethodDiffReport {
  ok: boolean;
  target: string;
  runtime: { bun: string; deno: string | null };
  entries: number;
  built: number;
  prebuilt: number;
  models: number;
  items: number;
  /** Planned methods whose generated inputs (and global arguments) validate. */
  inputsValid: number;
  loads: Record<Variant, { ok: number; helpers?: number; failed: { bundle: string; error: string }[] } | null>;
  byAttribution: Record<string, number>;
  byLevel: Record<string, number>;
  results: ItemReport[];
  /** True when --budget ran out before every method ran everywhere. */
  truncated: boolean;
  bundleFailures: { label: string; stage: string; error: string }[];
  durationMs: number;
  error?: { stage: string; message: string };
}

interface ChildRun {
  code: number | null;
  timedOut: boolean;
  stderrTail: string;
}

function readLines(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // A line cut short by a kill.
    }
  }
  return out;
}

function findBundles(dir: string, out: string[] = []): string[] {
  let names: import("node:fs").Dirent[];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of names) {
    const p = join(dir, d.name);
    if (d.isDirectory()) findBundles(p, out);
    else if (d.isFile() && (extname(d.name) === ".js" || extname(d.name) === ".mjs")) out.push(p);
  }
  return out.sort();
}

async function spawnLimited(argv: string[], opts: { cwd: string; env?: Record<string, string>; timeoutMs: number }): Promise<ChildRun> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, Math.max(1000, opts.timeoutMs));
  // Keep only the end of stderr: extensions can print a lot.
  let tail = "";
  const reader = proc.stderr.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    tail = (tail + dec.decode(value, { stream: true })).slice(-8000);
  }
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, timedOut, stderrTail: tail };
}

export interface MethodDiffOptions {
  cacheDir: string;
  workDir?: string;
  deno?: string;
  methodTimeoutSeconds?: number;
  budgetSeconds?: number;
  sandbox?: boolean;
}

export async function methodDiff(target: string, options: MethodDiffOptions): Promise<MethodDiffReport> {
  const started = performance.now();
  const deadline = Date.now() + (options.budgetSeconds ?? 1200) * 1000;
  const methodTimeoutMs = (options.methodTimeoutSeconds ?? 20) * 1000;
  const sandboxed = options.sandbox !== false;
  const denoBin = options.deno ?? Bun.which("deno");
  const targetDir = resolve(target);
  const report: MethodDiffReport = {
    ok: false,
    target,
    runtime: { bun: Bun.version, deno: null },
    entries: 0,
    built: 0,
    prebuilt: 0,
    models: 0,
    items: 0,
    inputsValid: 0,
    loads: { deno: null, "bun-prebuilt": null, "bun-built": null },
    byAttribution: {},
    byLevel: {},
    results: [],
    truncated: false,
    bundleFailures: [],
    durationMs: 0,
  };
  const finish = () => {
    report.durationMs = Math.round(performance.now() - started);
    return report;
  };
  if (sandboxed && !bwrapAvailable()) {
    report.error = { stage: "arguments", message: "bwrap (bubblewrap) is not installed: install it, or pass --no-sandbox" };
    return finish();
  }
  if (denoBin) {
    const v = Bun.spawnSync([denoBin, "--version"], { stdout: "pipe", stderr: "ignore" });
    report.runtime.deno = /deno (\S+)/.exec(v.stdout.toString())?.[1] ?? null;
  }

  const work = options.workDir ? resolve(options.workDir) : mkdtempSync(join(tmpdir(), "buno-method-diff-"));
  mkdirSync(work, { recursive: true });
  const cacheDir = resolve(options.cacheDir);
  mkdirSync(cacheDir, { recursive: true });
  const writable = [work, cacheDir].filter((p, i, all) => !all.slice(0, i).some((q) => p === q || p.startsWith(`${q}/`)));
  const readOnly = [targetDir].filter((p) => !writable.some((w) => p === w || p.startsWith(`${w}/`)));
  const wrap = (cmd: string[], env: Record<string, string> = {}) =>
    sandboxed ? sandboxCommand(cmd, { writable: [work], readOnly, env, cwd: REPO }) : cmd;

  try {
    // 1. buno's bundles.
    const bundleCmd = [process.execPath, RUNNER, targetDir, "--bundle-only", "--json", "--work-dir", join(work, "bundle"), "--cache-dir", cacheDir];
    const bproc = Bun.spawn(sandboxed ? sandboxCommand(bundleCmd, { writable, readOnly, cwd: REPO }) : bundleCmd, {
      cwd: REPO,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [bout, berr] = await Promise.all([new Response(bproc.stdout).text(), new Response(bproc.stderr).text()]);
    await bproc.exited;
    let bundled:
      | { error?: { stage?: string; message?: string }; entries?: number; built?: { kind: string; relLabel: string; entryPath: string; bundlePath: string; filesDir?: string }[]; failures?: { label?: string; stage?: string; error?: string }[] }
      | undefined;
    try {
      bundled = bout.trim() ? JSON.parse(bout) : undefined;
    } catch {
      bundled = undefined;
    }
    if (!bundled) {
      report.error = { stage: "bundle", message: `bundler gave no report (exit ${bproc.exitCode}): ${berr.trim().split("\n").slice(-20).join("\n")}` };
      return finish();
    }
    report.entries = bundled.entries ?? 0;
    report.bundleFailures = (bundled.failures ?? []).map((f) => ({ label: String(f.label ?? ""), stage: String(f.stage ?? ""), error: String(f.error ?? "").slice(0, 4000) }));
    if (bundled.error && !bundled.built) {
      report.error = { stage: String(bundled.error.stage ?? "bundle"), message: String(bundled.error.message ?? "") };
      return finish();
    }
    const models = (bundled.built ?? []).filter((b) => b.kind === "model" || b.kind === "auto");
    report.built = models.length;

    // Swamp's bundles, each matched to the entry of the same base name for its ctx.extensionFile() root.
    const prebuilt = findBundles(join(targetDir, ".swamp", "bundles"));
    report.prebuilt = prebuilt.length;
    const filesDirByBundle: Record<string, string> = {};
    for (const b of models) if (b.filesDir) filesDirByBundle[b.bundlePath] = b.filesDir;
    for (const p of prebuilt) {
      const stem = basename(p).replace(/\.[cm]?js$/, "");
      const dirs = new Set(models.filter((b) => basename(b.entryPath).replace(/\.[cm]?[jt]sx?$/, "") === stem).map((b) => b.filesDir ?? ""));
      if (dirs.size === 1) {
        const d = [...dirs][0]!;
        if (d) filesDirByBundle[p] = d;
      }
    }

    const bundlesOf: Record<Variant, string[]> = {
      deno: denoBin ? prebuilt : [],
      "bun-prebuilt": prebuilt,
      "bun-built": models.map((b) => b.bundlePath),
    };

    const childCommand = (variant: Variant, jobPath: string, env: Record<string, string>) =>
      variant === "deno"
        ? wrap([denoBin!, "run", "-A", "--no-check", "--quiet", CHILD, jobPath], { ...env, DENO_NO_UPDATE_CHECK: "1", DENO_DIR: join(work, "deno-dir") })
        : wrap([process.execPath, "--preload", POLYFILL, CHILD, jobPath], env);

    /** A fresh place for one child: its own copy of the repo, HOME and TMPDIR. */
    const setup = (name: string) => {
      const dir = join(work, name);
      const repoDir = join(dir, "repo");
      const home = join(dir, "home");
      const tmp = join(dir, "tmp");
      cpSync(targetDir, repoDir, { recursive: true, verbatimSymlinks: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(tmp, { recursive: true });
      const replacements: Record<string, string> = {
        [repoDir]: "<repo>",
        [home]: "<home>",
        [tmp]: "<tmp>",
        [targetDir]: "<repo>",
        [work]: "<work>",
        [REPO]: "<buno>",
      };
      return { dir, repoDir, env: { HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp }, replacements };
    };

    // 2. Plan: from the reference when there is one.
    const planVariant: Variant = bundlesOf.deno.length > 0 ? "deno" : "bun-built";
    if (bundlesOf[planVariant].length === 0) {
      report.error = { stage: "plan", message: "no model bundles to run" };
      report.ok = models.length === 0 && prebuilt.length === 0;
      return finish();
    }
    const plan = setup("plan");
    const planJob: ChildJob = {
      mode: "plan",
      bundles: bundlesOf[planVariant],
      filesDirByBundle,
      repoDir: plan.repoDir,
      out: join(plan.dir, "out.jsonl"),
      methodTimeoutMs,
      replacements: plan.replacements,
    };
    writeFileSync(join(plan.dir, "job.json"), JSON.stringify(planJob));
    const planRun = await spawnLimited(childCommand(planVariant, join(plan.dir, "job.json"), plan.env), {
      cwd: REPO,
      timeoutMs: Math.min(300_000, deadline - Date.now()),
    });
    const planLines = readLines(planJob.out);
    const items = planLines.filter((l) => l.kind === "item").map((l) => l.item as PlanItem);
    if (!planLines.some((l) => l.kind === "done")) {
      report.error = {
        stage: "plan",
        message: `planning under ${planVariant} did not finish (${planRun.timedOut ? "timed out" : `exit ${planRun.code}`}): ${planRun.stderrTail.trim().split("\n").slice(-10).join("\n")}`,
      };
      return finish();
    }
    report.items = items.length;
    report.models = new Set(items.map((i) => i.type)).size;
    report.inputsValid = items.filter((i) => i.inputsValid !== false && i.globalArgsValid !== false).length;
    if (items.length === 0) {
      const failed = planLines.filter((l) => l.kind === "load" && !l.ok);
      if (failed.length > 0) report.error = { stage: "plan", message: `no model loaded under ${planVariant}: ${String(failed[0]!.error)}` };
      report.ok = !report.error;
      return finish();
    }

    // 3. The three runs.
    /** Runs `subset` (default: every planned method) under `variant`, in the directory `dirName`. */
    const runVariant = async (variant: Variant, subset: PlanItem[] = items, dirName: string = variant): Promise<(MethodOutcome | undefined)[]> => {
      const outcomes: (MethodOutcome | undefined)[] = new Array(subset.length);
      if (bundlesOf[variant].length === 0) return outcomes;
      const ctx = setup(dirName);
      const out = join(ctx.dir, "out.jsonl");
      const loads = new Map<string, LoadRecord>();
      let next = 0;
      for (let attempt = 0; next < subset.length && attempt <= subset.length; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining < 5000) {
          report.truncated = true;
          break;
        }
        const job: ChildJob = {
          mode: "run",
          bundles: bundlesOf[variant],
          filesDirByBundle,
          repoDir: ctx.repoDir,
          out,
          methodTimeoutMs,
          replacements: ctx.replacements,
          items: subset,
          skip: next,
        };
        const jobPath = join(ctx.dir, `job-${attempt}.json`);
        writeFileSync(jobPath, JSON.stringify(job));
        const before = readLines(out).length;
        const ownLimit = 60_000 + (subset.length - next) * (methodTimeoutMs + 2000);
        const run = await spawnLimited(childCommand(variant, jobPath, ctx.env), {
          cwd: REPO,
          timeoutMs: Math.min(remaining, ownLimit),
        });
        // Killed because the budget ran out, not because a method hung: the
        // method it was in did not time out, and is left unrun.
        const budgetKill = run.timedOut && remaining <= ownLimit;
        const lines = readLines(out).slice(before);
        let started: number | undefined;
        for (const l of lines) {
          if (l.kind === "load" && !loads.has(String(l.bundle))) loads.set(String(l.bundle), l as unknown as LoadRecord);
          if (l.kind === "start") started = Number(l.index);
          if (l.kind === "result") {
            const i = Number(l.index);
            outcomes[i] = l.outcome as MethodOutcome;
            next = i + 1;
            if (started === i) started = undefined;
          }
        }
        if (next >= subset.length) break;
        if (budgetKill) {
          report.truncated = true;
          break;
        }
        const cause = run.timedOut ? "timed out" : `exited ${run.code}`;
        if (started !== undefined) {
          // The child died, or hung, in the middle of this method: record it and go on after it.
          const it = subset[started]!;
          outcomes[started] = {
            type: it.type,
            method: it.method,
            outcome: run.timedOut ? "timeout" : "killed",
            error: { name: "ChildExit", message: `child ${cause} during the method`, kind: run.timedOut ? "timeout" : "exit" },
            resources: [],
            files: [],
            returnValue: null,
            logCount: 0,
            // Killed past its timeout: it ran at least that long.
            durationMs: run.timedOut ? methodTimeoutMs : 0,
          };
          next = started + 1;
          appendFileSync(join(ctx.dir, "restarts.log"), `${started} ${cause}\n${run.stderrTail.slice(-2000)}\n`);
        } else {
          // Died before running anything (while loading): nothing more this child can tell.
          for (let i = next; i < subset.length; i++) {
            const it = subset[i]!;
            outcomes[i] = {
              type: it.type,
              method: it.method,
              outcome: "killed",
              error: { name: "ChildExit", message: `child ${cause} before the method: ${run.stderrTail.trim().split("\n").slice(-3).join(" | ")}`, kind: "exit" },
              resources: [],
              files: [],
              returnValue: null,
              logCount: 0,
              durationMs: 0,
            };
          }
          break;
        }
      }
      const records = [...loads.values()];
      if (dirName === variant) report.loads[variant] = {
        ok: records.filter((r) => r.ok && !r.helper).length,
        helpers: records.filter((r) => r.helper).length,
        failed: records.filter((r) => !r.ok).map((r) => ({ bundle: r.bundle.replace(work, "<work>").replace(targetDir, "<repo>"), error: String(r.error ?? "") })),
      };
      return outcomes;
    };
    const [deno, bunPrebuilt, bunBuilt] = await Promise.all(VARIANTS.map((v) => runVariant(v)));

    // 4. Judge. A method whose runs differ runs again under Deno: when Deno
    // does not agree with itself, the method is nondeterministic (live system
    // data, crypto randomness, timing), not a buno difference.
    const firstPass = items.map((_, i) => judge(deno![i], bunPrebuilt![i], bunBuilt![i]));
    // Every run that has bundles reached the method (the budget did not run out first).
    const ranEverywhere = (i: number) =>
      [deno, bunPrebuilt, bunBuilt].every((runs, k) => bundlesOf[VARIANTS[k]!].length === 0 || runs![i] !== undefined);
    const recheck = items.map((_, i) => i).filter((i) => ranEverywhere(i) && firstPass[i]!.level !== "same" && deno![i] !== undefined);
    const again: (MethodOutcome | undefined)[] = new Array(items.length);
    if (recheck.length > 0 && deadline - Date.now() > 10_000) {
      const rerun = await runVariant("deno", recheck.map((i) => items[i]!), "deno-recheck");
      recheck.forEach((i, k) => (again[i] = rerun[k]));
    }
    const brief = (o: MethodOutcome | undefined) =>
      o === undefined ? undefined : o.error ? `${o.outcome} ${o.error.kind}: ${maskMessage(o.error.message)}` : o.outcome;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const runs: Record<Variant, MethodOutcome | undefined> = { deno: deno![i], "bun-prebuilt": bunPrebuilt![i], "bun-built": bunBuilt![i] };
      // The budget ran out before this method ran in every run: nothing to judge.
      if (!ranEverywhere(i)) continue;
      let v: Verdict = firstPass[i]!;
      const self = again[i] ? compareOutcomes(runs.deno!, again[i]!) : undefined;
      if (v.level !== "same" && self && self.level !== "same") {
        v = { attribution: "nondeterministic", level: v.level, fields: v.fields };
      }
      report.byAttribution[v.attribution] = (report.byAttribution[v.attribution] ?? 0) + 1;
      report.byLevel[v.level] = (report.byLevel[v.level] ?? 0) + 1;
      const b: Partial<Record<Variant, string>> = {};
      for (const variant of VARIANTS) {
        const s = brief(runs[variant]);
        if (s !== undefined) b[variant] = s;
      }
      report.results.push({
        type: it.type,
        method: it.method,
        ...(it.methodKind ? { methodKind: it.methodKind } : {}),
        inputsValid: it.inputsValid,
        globalArgsValid: it.globalArgsValid,
        attribution: v.attribution,
        level: v.level,
        fields: v.fields,
        brief: b,
        ...(v.level !== "same" ? { outcomes: Object.fromEntries(VARIANTS.filter((x) => runs[x]).map((x) => [x, runs[x]])) } : {}),
      });
    }
    report.ok = !report.truncated;
    return finish();
  } finally {
    if (!options.workDir) removeBestEffort(work);
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "cache-dir": { type: "string" },
      "work-dir": { type: "string" },
      deno: { type: "string" },
      "method-timeout": { type: "string" },
      budget: { type: "string" },
      "no-sandbox": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });
  if (values.help || positionals.length !== 1 || !values["cache-dir"]) {
    console.log(
      "Usage: bun scripts/run-method-diff.ts <path> --cache-dir <dir> [--work-dir <dir>] [--deno <bin>] [--method-timeout <s>] [--budget <s>] [--no-sandbox] [--json]",
    );
    process.exit(values.help ? 0 : 2);
  }
  const report = await methodDiff(positionals[0]!, {
    cacheDir: values["cache-dir"],
    workDir: values["work-dir"],
    deno: values.deno,
    methodTimeoutSeconds: values["method-timeout"] ? Number(values["method-timeout"]) : undefined,
    budgetSeconds: values.budget ? Number(values.budget) : undefined,
    sandbox: !values["no-sandbox"],
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(
      `${report.target}: ${report.models} models, ${report.items} methods (${report.inputsValid} with valid generated inputs), ` +
        `bundles: ${report.built} built, ${report.prebuilt} prebuilt`,
    );
    for (const [v, l] of Object.entries(report.loads)) {
      if (l) console.log(`  ${v}: ${l.ok} loaded${l.failed.length ? `, ${l.failed.length} failed: ${l.failed[0]!.error.split("\n")[0]}` : ""}`);
    }
    console.log(`  verdicts: ${JSON.stringify(report.byAttribution)} levels: ${JSON.stringify(report.byLevel)}`);
    for (const r of report.results.filter((x) => x.level !== "same")) {
      console.log(`  ${r.attribution}/${r.level} ${r.type}.${r.method} [${r.fields.join(", ")}]`);
      for (const [v, s] of Object.entries(r.brief)) console.log(`      ${v}: ${s}`);
    }
    if (report.error) console.log(`  ERROR [${report.error.stage}] ${report.error.message}`);
  }
  process.exit(report.error ? 1 : 0);
}
