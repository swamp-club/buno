#!/usr/bin/env bun
/**
 * Swamp compatibility check.
 *
 * 1. Contracts: test/swamp-compat/*_test.ts on Bun
 *    (`bun test --isolate --preload ./src/polyfill.ts`) and on Deno as the
 *    reference. Both must pass every test.
 * 2. Bundled extensions: each extension entry point under
 *    `<swamp>/extensions/` is bundled with `deno bundle --platform deno`
 *    twice, as Swamp does (zod external for in-process loading, and
 *    self-contained), and each bundle is loaded and run by
 *    test/swamp-compat/run_bundle.ts three ways: under
 *    `bun --preload buno/polyfill`, inside a `bun build --compile` binary
 *    of test/swamp-compat/run_bundle_standalone.ts (as a compiled Swamp
 *    loads extensions from disk), and under `deno run -A` as the reference.
 *    All three must pass with the same checks.
 *    The same runs cover a curated set of swamp-extensions packages, one or
 *    more per kind (EXTENSION_SMOKE: model, vault, datastore, report), each
 *    bundled from its own directory with its own deno.json and lock
 *    (`--frozen`, so the checkout is never written), as Swamp's
 *    denoProjectArgs does. `deno bundle` fetches their npm/jsr dependencies
 *    on the first run.
 * 3. Extension tests: `<swamp>/extensions/` is copied into
 *    .cache/swamp-compat/extensions (git-ignored, inside the repo so zod,
 *    fast-check and @std/* resolve from buno's pinned devDependencies) and
 *    every `*_test.ts` runs with `bun test --isolate --preload`. Every test
 *    must pass, every file must be reported, and the total pass count must
 *    equal `deno test` on the original tree.
 * 4. Swamp's src/ tests: every src test file whose imports resolve from
 *    buno's devDependencies runs on `deno test` and on `bun test`, compared
 *    test by test (see srcTests()).
 *
 * Usage: bun scripts/run-swamp-compat.ts [--swamp <dir>] [--extensions <dir>] [--deno <bin>] [--no-deno] [--require]
 *   --swamp       the Swamp checkout (default: ../swamp next to this repo)
 *   --extensions  the swamp-extensions checkout (default: ../swamp-extensions)
 *   --no-deno     skip the Deno reference runs (contracts, test counts and
 *                 bundle runs; bundling itself still needs deno)
 *   --require     fail, instead of skipping, when a checkout or a curated
 *                 extension package is missing
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { removeRetrying } from "./lib/fs_retry.ts";
import { type JUnitCase, parseJUnit } from "./lib/junit.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const swamp = resolve(repo, option("--swamp") ?? "../swamp");
const swampExtensions = resolve(repo, option("--extensions") ?? "../swamp-extensions");
const denoBin = option("--deno") ?? "deno";
const withDeno = !argv.includes("--no-deno");
const requireSwamp = argv.includes("--require");

const work = join(repo, ".cache", "swamp-compat");
const problems: string[] = [];

function run(cmd: string[], cwd = repo, timeoutMs = 600_000) {
  const p = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1", SWAMP_NO_TELEMETRY: "1" },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return {
    code: p.exitCode ?? 1,
    // Bun 1.4.5's spawnSync: a timeout kill gives exitCode null, signalCode
    // "SIGKILL" and exitedDueToTimeout true; a crash gives the signal and
    // exitedDueToTimeout undefined; an ordinary exit leaves both undefined.
    signal: p.signalCode ?? undefined,
    timedOut: p.exitedDueToTimeout === true,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  };
}

type RunResult = ReturnType<typeof run>;
/** One batch of a runBatched() call: its index and report path, whether it wrote it, and how it exited. */
type BatchExit = RunResult & { batch: number; xml: string; reported: boolean };

/** `exit 1`, `SIGSEGV` or `SIGKILL after the 1200 s timeout`. */
function describeExit(e: RunResult, timeoutMs = 1_200_000): string {
  if (e.timedOut) return `${e.signal ?? "killed"} after the ${timeoutMs / 1000} s timeout`;
  return e.signal !== undefined ? String(e.signal) : `exit ${e.code}`;
}

/**
 * One problem per batch that wrote no report. Every runner exits non-zero
 * when a test fails, even after writing its report (bun batches holding
 * SRC_KNOWN_DIFFERENCES always exit 1), so the first non-zero exit is not
 * the batch that broke: pick by `reported`.
 */
function reportMissing(label: string, exits: BatchExit[], tail: (e: BatchExit) => string): void {
  for (const e of exits.filter((e) => !e.reported)) {
    problems.push(
      `src tests: ${label} batch ${e.batch} of 0..${exits.length - 1} wrote no ${relative(repo, e.xml)} ` +
        `(${describeExit(e)}):\n${tail(e)}`,
    );
  }
}

/**
 * Splits `files` into batches whose joined length stays well under Windows'
 * 32,767-character command-line limit (`uv_spawn` fails with ENAMETOOLONG
 * past it), so hundreds of test paths never go on one command line.
 */
function batches(files: string[], budget = 24_000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const f of files) {
    if (cur.length > 0 && len + f.length + 1 > budget) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(f);
    len += f.length + 1;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * Runs `cmd(files, xml)` once per batch of `files`, each writing its own JUnit
 * report, and concatenates the parsed cases. Undefined if any batch produced no
 * report; `exits` collects each batch's index, whether it wrote a report, exit
 * code / signal / timeout and output, for diagnostics (see reportMissing()).
 */
function runBatched(
  files: string[],
  xmlBase: string,
  attr: "classname" | "file",
  cmd: (files: string[], xml: string) => string[],
  cwd: string,
  exits: BatchExit[],
): JUnitCase[] | undefined {
  const all: JUnitCase[] = [];
  batches(files).forEach((batch, i) => {
    const xml = `${xmlBase}.${i}.xml`;
    rmSync(xml, { force: true });
    const r = run(cmd(batch, xml), cwd, 1_200_000);
    const cases = readCases(xml, attr);
    exits.push({ ...r, batch: i, xml, reported: cases !== undefined });
    if (cases) all.push(...cases);
  });
  return exits.every((e) => e.reported) ? all : undefined;
}

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") out.push(...walk(p, keep));
    } else if (keep(p)) {
      out.push(p);
    }
  }
  return out.sort();
}

function readCases(xmlPath: string, attr: "classname" | "file"): JUnitCase[] | undefined {
  try {
    return parseJUnit(readFileSync(xmlPath, "utf8"), attr);
  } catch {
    return undefined;
  }
}

function summarize(cases: JUnitCase[]) {
  const by = { passed: 0, failed: 0, skipped: 0 };
  for (const c of cases) by[c.outcome]++;
  return by;
}

/**
 * Every `src/**\/*_test.ts` whose transitive imports buno can resolve
 * (relative modules, `node:*`, and the bare specifiers buno pins as
 * devDependencies) runs under `deno test` on the checkout and under
 * `bun test --isolate --preload` on a copy in .cache/swamp-compat/src-tests
 * (src/ and design/ whole, since tests read files next to them, plus every
 * imported module outside them). Outcomes are compared test by test; every
 * difference must be listed in SRC_KNOWN_DIFFERENCES, and every entry there
 * must still differ.
 */
function srcTests(): void {
  const copy = join(work, "src-tests");
  rmSync(copy, { recursive: true, force: true });
  const { tests, modules } = resolvableSrcTests();
  const selected = tests.filter((t) => !(t in SRC_SKIPPED_FILES));
  for (const d of ["src", "design"]) {
    if (existsSync(join(swamp, d))) cpSync(join(swamp, d), join(copy, d), { recursive: true });
  }
  for (const m of modules) {
    const dest = join(copy, relative(swamp, m));
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(m, dest);
    }
  }

  const bunExits: BatchExit[] = [];
  const toSwampPath = (f: string) => f.replace(/\\/g, "/").replace(/^.*?\/src-tests\//, "");
  const bunCases = runBatched(
    selected.map((t) => `./${relative(repo, join(copy, t)).replace(/\\/g, "/")}`),
    join(work, "src-tests.bun"),
    "file",
    (files, xml) => [
      process.execPath,
      "test",
      "--isolate",
      "--preload",
      "./src/polyfill.ts",
      "--reporter=junit",
      `--reporter-outfile=${xml}`,
      ...files,
    ],
    repo,
    bunExits,
  )?.map((c) => ({ ...c, file: toSwampPath(c.file) }));
  if (!bunCases) {
    reportMissing("bun", bunExits, (e) => `${e.stdout.slice(-4000)}${e.stderr.slice(-4000)}`);
    return;
  }
  const bs = summarize(bunCases);
  const bunFiles = new Set(bunCases.map((c) => c.file));
  console.log(
    `src tests (bun): ${selected.length} of ${tests.length} resolvable files (${bunFiles.size} reported), ` +
      `${bs.passed} passed, ${bs.failed} failed, ${bs.skipped} skipped`,
  );
  for (const t of selected) if (!bunFiles.has(t)) problems.push(`src tests: ${t} not reported by bun`);
  const key = (c: JUnitCase) => `${c.file} :: ${c.name}`;
  if (!withDeno) {
    // No reference run to compare with: a failure on Bun must be a known difference.
    for (const c of bunCases) {
      if (c.outcome === "failed" && !(key(c) in SRC_KNOWN_DIFFERENCES)) {
        problems.push(`src tests (bun): ${key(c)}: ${c.message?.slice(0, 300) ?? ""}`);
      }
    }
    return;
  }

  const denoExits: BatchExit[] = [];
  const denoAll = runBatched(
    selected,
    join(work, "src-tests.deno"),
    "classname",
    (files, xml) => [denoBin, "test", "-A", "--no-check", "--unstable-bundle", "--unstable-net", `--junit-path=${xml}`, ...files],
    swamp,
    denoExits,
  )?.map((c) => ({ ...c, file: c.file.replace(/^\.\//, "") }));
  if (!denoAll) {
    reportMissing("deno", denoExits, (e) => e.stderr.slice(-4000));
    return;
  }
  // Deno reports `t.step()` results as `parent > step` cases; the bridge runs steps inline.
  const tops = new Map<string, Set<string>>();
  for (const c of denoAll) {
    if (!tops.has(c.file)) tops.set(c.file, new Set());
    tops.get(c.file)!.add(c.name);
  }
  const denoCases = denoAll.filter((c) =>
    ![...tops.get(c.file)!].some((top) => top !== c.name && c.name.startsWith(`${top} > `))
  );
  const ds = summarize(denoCases);
  console.log(`src tests (deno): ${ds.passed} passed, ${ds.failed} failed, ${ds.skipped} skipped`);

  const denoMap = new Map(denoCases.map((c) => [key(c), c]));
  const bunMap = new Map(bunCases.map((c) => [key(c), c]));
  const differing = new Set<string>();
  let same = 0;
  for (const k of new Set([...denoMap.keys(), ...bunMap.keys()])) {
    const dc = denoMap.get(k);
    const bc = bunMap.get(k);
    const detail = !dc
      ? `only on bun (${bc!.outcome})`
      : !bc
      ? `only on deno (${dc.outcome})`
      : dc.outcome !== bc.outcome
      ? `deno ${dc.outcome}, bun ${bc.outcome}${bc.message ? ` (${bc.message.slice(0, 300)})` : ""}`
      : undefined;
    if (detail === undefined) {
      same++;
      continue;
    }
    differing.add(k);
    if (!(k in SRC_KNOWN_DIFFERENCES)) problems.push(`src tests: ${k}: ${detail}`);
  }
  for (const k of Object.keys(SRC_KNOWN_DIFFERENCES)) {
    if (!differing.has(k)) problems.push(`src tests: stale SRC_KNOWN_DIFFERENCES entry (no longer differs): ${k}`);
  }
  console.log(
    `src tests: ${same} identical, ${differing.size} known differences ` +
      `(${Object.keys(SRC_SKIPPED_FILES).length} file(s) not run)`,
  );
}

/** Bare specifiers (and prefixes) that resolve from buno's devDependencies. */
const RESOLVABLE = [
  "@std/assert",
  "@std/async",
  "@std/bytes",
  "@std/cli",
  "@std/fmt",
  "@std/io",
  "@std/path",
  "@std/testing",
  "zod",
  "fast-check",
];

function resolvable(spec: string): boolean {
  if (spec.startsWith("node:") || spec === "npm:zod" || spec.startsWith("npm:zod@")) return true;
  return RESOLVABLE.some((p) => spec === p || spec.startsWith(`${p}/`));
}

/** Test files (relative to the checkout) whose import closure is resolvable, and the modules it covers. */
function resolvableSrcTests(): { tests: string[]; modules: Set<string> } {
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  const modules = new Set<string>();
  const tests: string[] = [];
  const all = walk(join(swamp, "src"), (p) => p.endsWith("_test.ts"));
  for (const test of all) {
    const seen = new Set<string>();
    const stack = [test];
    let ok = true;
    while (stack.length > 0 && ok) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      let source: string;
      try {
        source = readFileSync(f, "utf8");
      } catch {
        ok = false;
        break;
      }
      for (const m of source.matchAll(importRe)) {
        const spec = m[1] ?? m[2]!;
        if (spec.startsWith(".")) stack.push(resolve(dirname(f), spec));
        else if (!resolvable(spec)) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    tests.push(relative(swamp, test).replace(/\\/g, "/"));
    for (const f of seen) modules.add(f);
  }
  return { tests, modules };
}

/** Files that cannot run under `bun test` at all, with the reason. */
const SRC_SKIPPED_FILES: Record<string, string> = {};

/** `file :: test` → why the outcome differs between deno test and bun test. */
const SRC_KNOWN_DIFFERENCES: Record<string, string> = {
  "src/serve/swamp_invocation_test.ts :: swampInvocation: from source it runs swamp's main module under deno":
    "Swamp-side port work: source mode is detected by matching Deno.execPath() against /deno(\\.exe)?$/, and under Bun it is the bun binary",
  "src/infrastructure/cel/secret_value_test.ts :: Secret: enumeration and descriptors refuse with a fault":
    "JavaScriptCore: structuredClone() of a Proxy throws without calling its ownKeys trap (V8 calls it), so one fault fewer is recorded",
  "src/presentation/output/json_stream_test.ts :: prettyJson: returns JSON.stringify(value, null, 2), and still does past its depth limit":
    "JavaScriptCore: JSON.stringify of a 6,000-deep object does not overflow the stack (V8 throws RangeError)",
};

mkdirSync(work, { recursive: true });

// 1. Contracts --------------------------------------------------------------
{
  const files = walk(join(repo, "test", "swamp-compat"), (p) => p.endsWith("_test.ts")).map((p) => relative(repo, p));
  const bunXml = join(work, "contracts.bun.xml");
  rmSync(bunXml, { force: true });
  const b = run([
    process.execPath,
    "test",
    "--isolate",
    "--preload",
    "./src/polyfill.ts",
    "--reporter=junit",
    `--reporter-outfile=${bunXml}`,
    ...files.map((f) => `./${f}`),
  ]);
  const bunCases = readCases(bunXml, "file");
  if (!bunCases) problems.push(`contracts: bun produced no report (exit ${b.code}):\n${b.stdout}${b.stderr}`);
  else {
    const s = summarize(bunCases);
    console.log(`contracts (bun): ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped`);
    for (const c of bunCases.filter((c) => c.outcome === "failed")) {
      problems.push(`contracts (bun): ${c.name}: ${c.message ?? ""}`);
    }
  }
  if (withDeno) {
    const denoXml = join(work, "contracts.deno.xml");
    rmSync(denoXml, { force: true });
    const d = run([denoBin, "test", "-A", "--config", "test/differential/deno.json", `--junit-path=${denoXml}`, ...files]);
    const denoCases = readCases(denoXml, "classname");
    if (!denoCases) problems.push(`contracts: deno produced no report (exit ${d.code}):\n${d.stdout}${d.stderr}`);
    else {
      const s = summarize(denoCases);
      console.log(`contracts (deno): ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped`);
      for (const c of denoCases.filter((c) => c.outcome === "failed")) {
        problems.push(`contracts (deno reference): ${c.name}: ${c.message ?? ""}`);
      }
      if (bunCases && summarize(bunCases).passed !== s.passed) {
        problems.push(`contracts: bun passed ${summarize(bunCases).passed}, deno passed ${s.passed}`);
      }
    }
  }
}

// Bundle runs (steps 2 and 2b) ------------------------------------------------

const bundleDir = join(work, "bundles");
rmSync(bundleDir, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });

interface BundleResult {
  ok: boolean;
  kind: string | null;
  checks: { name: string; ok: boolean; detail?: string }[];
}

let harness: string | null | undefined;

/** The compiled bundle harness, built on first use (undefined if the build failed). */
function compiledHarness(): string | undefined {
  if (harness !== undefined) return harness ?? undefined;
  const exe = join(work, "bin", process.platform === "win32" ? "run_bundle.exe" : "run_bundle");
  mkdirSync(dirname(exe), { recursive: true });
  // A previous run's binary may still be locked on Windows (see lib/fs_retry.ts).
  try {
    removeRetrying(exe);
  } catch (err) {
    problems.push(`compiled harness: could not remove the previous ${relative(repo, exe)}: ${err}`);
    harness = null;
    return undefined;
  }
  const r = run([process.execPath, "build", "--compile", "test/swamp-compat/run_bundle_standalone.ts", "--outfile", exe]);
  if (r.code !== 0 || !existsSync(exe)) {
    problems.push(`compiled harness: bun build --compile failed (exit ${r.code}):\n${r.stdout}${r.stderr}`);
    harness = null;
    return undefined;
  }
  return (harness = exe);
}

/**
 * Runs one bundle under each runtime: bun with the polyfill preloaded (as
 * consumers load `@swamp-club/buno/polyfill`, resolved here by self-reference), the
 * compiled harness, and Deno. Every run must pass, with the same check names
 * and outcomes as the bun run.
 */
function runBundle(label: string, out: string, mode: "external" | "self-contained"): void {
  const runners: [string, string[]][] = [
    ["bun", [process.execPath, "--preload", "@swamp-club/buno/polyfill", "test/swamp-compat/run_bundle.ts", out, mode]],
  ];
  const exe = compiledHarness();
  if (exe) runners.push(["compiled", [exe, out, mode]]);
  if (withDeno) runners.push(["deno", [denoBin, "run", "-A", "--quiet", "test/swamp-compat/run_bundle.ts", out, mode]]);
  const results = new Map<string, BundleResult>();
  let cleanExits = true;
  for (const [runtime, cmd] of runners) {
    const r = run(cmd, repo, 300_000);
    let result: BundleResult | undefined;
    try {
      result = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1) ?? "");
    } catch {
      // reported below
    }
    // The last line must be the harness's own report, not some other JSON value.
    if (!result || typeof result !== "object" || !Array.isArray(result.checks)) {
      problems.push(`bundle ${label} [${runtime}]: no result (${describeExit(r, 300_000)}):\n${r.stdout}${r.stderr}`);
      continue;
    }
    // The harness ends with Deno.exit(ok ? 0 : 1): a report followed by any
    // other exit (a crash or a hang while exiting) is a failure of its own.
    if (r.timedOut || r.signal !== undefined || r.code !== (result.ok ? 0 : 1)) {
      cleanExits = false;
      problems.push(
        `bundle ${label} [${runtime}]: reported ok=${result.ok} but ended with ${describeExit(r, 300_000)}:\n${r.stderr.slice(-2000)}`,
      );
    }
    results.set(runtime, result);
    for (const c of result.checks.filter((c) => !c.ok)) {
      problems.push(`bundle ${label} [${runtime}]: ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
    }
  }
  const signature = (res: BundleResult) => res.checks.map((c) => `${c.ok ? "ok" : "FAILED"} ${c.name}`);
  const reference = results.get("bun");
  if (reference) {
    for (const [runtime, res] of results) {
      const [a, b] = [signature(reference), signature(res)];
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        problems.push(
          `bundle ${label}: ${runtime} ran different checks than bun:\n  bun: ${a.join("; ")}\n  ${runtime}: ${b.join("; ")}`,
        );
      }
    }
  }
  const summary = [...results].map(([runtime, res]) =>
    `${runtime} ${res.checks.filter((c) => c.ok).length}/${res.checks.length}`
  ).join(", ");
  const ok = results.size === runners.length && cleanExits && [...results.values()].every((r) => r.ok);
  console.log(`bundle ${label} (${reference?.kind ?? "?"}): ${ok ? "OK" : "FAILED"} (${summary} checks)`);
}

/** Bundles `entry` twice as Swamp does (zod external, self-contained) and runs both. */
function smokeBundle(name: string, entry: string, cwd: string, config: string[]): void {
  for (const mode of ["external", "self-contained"] as const) {
    const out = join(bundleDir, `${name}.${mode}.js`);
    const externals = mode === "external" ? ["--external", "npm:zod@4", "--external", "npm:zod", "--external", "zod"] : [];
    const bundled = run(
      [denoBin, "bundle", "--unstable-bundle", ...config, ...externals, "--platform", "deno", "-o", out, entry],
      cwd,
    );
    if (bundled.code !== 0) {
      problems.push(`bundle ${name} (${mode}): deno bundle failed:\n${bundled.stderr}`);
      continue;
    }
    runBundle(`${name} (${mode})`, out, mode);
  }
}

/**
 * swamp-extensions packages smoked in step 2b: one or more per kind, chosen
 * because their extensions run offline against fakes in run_bundle.ts (git
 * in a scratch repository, a fake `op`, local fake S3 and GCS endpoints, the
 * reports' own test contexts). The AWS models are left out: hundreds of
 * them, all the same shape as git.
 */
const EXTENSION_SMOKE: { pkg: string; entry: string }[] = [
  { pkg: "git", entry: "extensions/models/git.ts" },
  { pkg: "vault/1password", entry: "extensions/vaults/onepassword.ts" },
  { pkg: "datastore/s3", entry: "extensions/datastores/s3.ts" },
  { pkg: "datastore/gcs", entry: "extensions/datastores/gcs.ts" },
  { pkg: "cfgmgmt", entry: "extensions/reports/state.ts" },
  { pkg: "cfgmgmt", entry: "extensions/reports/node_state.ts" },
  { pkg: "cfgmgmt", entry: "extensions/reports/workflow_summary.ts" },
];

const extensionsDir = join(swamp, "extensions");
if (!existsSync(extensionsDir) || !statSync(extensionsDir).isDirectory()) {
  const msg = `no Swamp checkout at ${swamp} (pass --swamp <dir>)`;
  if (requireSwamp) problems.push(msg);
  else console.log(`swamp-compat: skipping bundles and extension tests: ${msg}`);
} else {
  // 2. Bundled extensions ---------------------------------------------------
  // Entry points: non-test modules not under (or named with) a leading `_`.
  const entries = walk(extensionsDir, (p) => {
    const rel = relative(extensionsDir, p);
    return p.endsWith(".ts") && !p.endsWith("_test.ts") && !rel.split(/[\\/]/).some((part) => part.startsWith("_"));
  });
  const config = existsSync(join(swamp, "deno.json")) ? ["--config", join(swamp, "deno.json")] : ["--no-config"];
  for (const entry of entries) {
    const name = relative(extensionsDir, entry).replace(/[\\/]/g, "__").replace(/\.ts$/, "");
    smokeBundle(name, entry, swamp, config);
  }
  if (entries.length === 0) problems.push(`no extension entry points under ${extensionsDir}`);

  // 3. Extension tests ------------------------------------------------------
  const copy = join(work, "extensions");
  rmSync(copy, { recursive: true, force: true });
  cpSync(extensionsDir, copy, { recursive: true });
  const tests = walk(copy, (p) => p.endsWith("_test.ts")).map((p) => relative(repo, p));
  const bunXml = join(work, "extensions.bun.xml");
  rmSync(bunXml, { force: true });
  const b = run([
    process.execPath,
    "test",
    "--isolate",
    "--preload",
    "./src/polyfill.ts",
    "--reporter=junit",
    `--reporter-outfile=${bunXml}`,
    ...tests.map((f) => `./${f}`),
  ]);
  const bunCases = readCases(bunXml, "file");
  if (!bunCases) {
    problems.push(`extension tests: bun produced no report (exit ${b.code}):\n${b.stdout}${b.stderr}`);
  } else {
    const s = summarize(bunCases);
    const files = new Set(bunCases.map((c) => c.file)).size;
    console.log(`extension tests (bun): ${tests.length} files (${files} reported), ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped`);
    if (files !== tests.length) problems.push(`extension tests: ${tests.length} files, ${files} reported by bun`);
    for (const c of bunCases.filter((c) => c.outcome === "failed")) {
      problems.push(`extension tests (bun): ${c.file} :: ${c.name}: ${c.message ?? ""}`);
    }
    if (withDeno) {
      const denoXml = join(work, "extensions.deno.xml");
      rmSync(denoXml, { force: true });
      const originals = tests.map((t) => relative(swamp, join(extensionsDir, relative(relative(repo, copy), t))));
      const d = run([denoBin, "test", "-A", "--no-check", `--junit-path=${denoXml}`, ...originals], swamp);
      const denoCases = readCases(denoXml, "classname");
      if (!denoCases) problems.push(`extension tests: deno produced no report (exit ${d.code}):\n${d.stderr}`);
      else {
        const ds = summarize(denoCases);
        console.log(`extension tests (deno): ${ds.passed} passed, ${ds.failed} failed, ${ds.skipped} skipped`);
        if (ds.passed !== s.passed) problems.push(`extension tests: bun passed ${s.passed}, deno passed ${ds.passed}`);
      }
    }
  }
  // 4. Swamp's own src/ tests -------------------------------------------------
  srcTests();
}

// 2b. Curated swamp-extensions bundles ------------------------------------------
if (!existsSync(swampExtensions) || !statSync(swampExtensions).isDirectory()) {
  const msg = `no swamp-extensions checkout at ${swampExtensions} (pass --extensions <dir>)`;
  if (requireSwamp) problems.push(msg);
  else console.log(`swamp-compat: skipping swamp-extensions bundles: ${msg}`);
} else {
  for (const { pkg, entry } of EXTENSION_SMOKE) {
    const pkgDir = join(swampExtensions, pkg);
    const name = `ext__${pkg}__${entry.split("/").at(-1)!.replace(/\.ts$/, "")}`.replace(/[\\/]/g, "__");
    if (!existsSync(join(pkgDir, entry)) || !existsSync(join(pkgDir, "deno.json"))) {
      const msg = `swamp-extensions: ${pkg}/${entry} (or its deno.json) is missing`;
      if (requireSwamp) problems.push(msg);
      else console.log(`swamp-compat: skipping ${msg}`);
      continue;
    }
    // Swamp's denoProjectArgs with a read-only lock: the package's own
    // config, and its lock without writing it.
    const lock = existsSync(join(pkgDir, "deno.lock")) ? "--frozen" : "--no-lock";
    smokeBundle(name, join(pkgDir, entry), pkgDir, ["--config", join(pkgDir, "deno.json"), lock]);
  }
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p}`);
  console.log("swamp-compat: FAILED");
  process.exit(1);
}
console.log("swamp-compat: OK");
