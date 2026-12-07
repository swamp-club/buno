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
 *    test/swamp-compat/run_bundle.ts under `bun --preload buno/polyfill`.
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
 * Usage: bun scripts/run-swamp-compat.ts [--swamp <dir>] [--deno <bin>] [--no-deno] [--require]
 *   --swamp    the Swamp checkout (default: ../swamp next to this repo)
 *   --no-deno  skip the Deno reference runs (contracts and test counts)
 *   --require  fail, instead of skipping steps 2–4, when the checkout is missing
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { type JUnitCase, parseJUnit } from "./lib/junit.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const swamp = resolve(repo, option("--swamp") ?? "../swamp");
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
  return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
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

  const bunXml = join(work, "src-tests.bun.xml");
  rmSync(bunXml, { force: true });
  const b = run([
    process.execPath,
    "test",
    "--isolate",
    "--preload",
    "./src/polyfill.ts",
    "--reporter=junit",
    `--reporter-outfile=${bunXml}`,
    ...selected.map((t) => `./${relative(repo, join(copy, t)).replace(/\\/g, "/")}`),
  ], repo, 1_200_000);
  const toSwampPath = (f: string) => f.replace(/\\/g, "/").replace(/^.*?\/src-tests\//, "");
  const bunCases = readCases(bunXml, "file")?.map((c) => ({ ...c, file: toSwampPath(c.file) }));
  if (!bunCases) {
    problems.push(`src tests: bun produced no report (exit ${b.code}):\n${b.stdout.slice(-4000)}${b.stderr.slice(-4000)}`);
    return;
  }
  const bs = summarize(bunCases);
  const bunFiles = new Set(bunCases.map((c) => c.file));
  console.log(
    `src tests (bun): ${selected.length} of ${tests.length} resolvable files (${bunFiles.size} reported), ` +
      `${bs.passed} passed, ${bs.failed} failed, ${bs.skipped} skipped`,
  );
  for (const t of selected) if (!bunFiles.has(t)) problems.push(`src tests: ${t} not reported by bun`);
  if (!withDeno) return;

  const denoXml = join(work, "src-tests.deno.xml");
  rmSync(denoXml, { force: true });
  const d = run(
    [denoBin, "test", "-A", "--no-check", "--unstable-bundle", "--unstable-net", `--junit-path=${denoXml}`, ...selected],
    swamp,
    1_200_000,
  );
  const denoAll = readCases(denoXml, "classname")?.map((c) => ({ ...c, file: c.file.replace(/^\.\//, "") }));
  if (!denoAll) {
    problems.push(`src tests: deno produced no report (exit ${d.code}):\n${d.stderr.slice(-4000)}`);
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

  const key = (c: JUnitCase) => `${c.file} :: ${c.name}`;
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
const SRC_SKIPPED_FILES: Record<string, string> = {
  "src/infrastructure/datastore_v3/commits_db_gate_test.ts":
    "hangs at 100% CPU: \"CommitsDbGate.tryExclusive: refused while another thread shares the gate…\" locks the gate file from a Blob-URL Worker (lockSync(false) / tryLockSync(true)) while the main thread holds a shared lock; under investigation in the FsFile lock code",
};

const FFI = "needs Deno.dlopen / Deno.UnsafePointer (Phase 3 FFI, agenda items 32–33)";

/** `file :: test` → why the outcome differs between deno test and bun test. */
const SRC_KNOWN_DIFFERENCES: Record<string, string> = {
  "src/infrastructure/runtime/process_test.ts :: windowsProcessGone: a still-active process is alive and its handle is closed":
    FFI,
  "src/infrastructure/runtime/process_test.ts :: windowsProcessGone: a process with an exit code is gone and its handle is closed":
    FFI,
  "src/infrastructure/runtime/process_test.ts :: windowsProcessGone: an unreadable exit code reads alive and the handle is closed":
    FFI,
  "src/infrastructure/runtime/process_test.ts :: windowsProcessGone: a process it cannot open is judged by the fallback":
    FFI,
  "src/infrastructure/runtime/process_test.ts :: processHostIdentity: is the hostname, plus the pid namespace on Linux": FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: parentPidOf: matches Deno.ppid for this process": FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: executablePathOf: names this process's own executable": FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: startTimeOf: this process started no later than this module loaded":
    FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: commandLineOf: reads this process's own arguments on Linux": FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: findAncestor: the parent is an ancestor, with its executable": FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: findAncestor: reports the ancestor's start time, no later than ours":
    FFI,
  "src/infrastructure/runtime/process_ancestry_test.ts :: processStateOf: this process runs, with a start time that does not change":
    FFI,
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
  const bundleDir = join(work, "bundles");
  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  for (const entry of entries) {
    const name = relative(extensionsDir, entry).replace(/[\\/]/g, "__").replace(/\.ts$/, "");
    for (const mode of ["external", "self-contained"] as const) {
      const out = join(bundleDir, `${name}.${mode}.js`);
      const externals = mode === "external" ? ["--external", "npm:zod@4", "--external", "npm:zod", "--external", "zod"] : [];
      const bundled = run(
        [denoBin, "bundle", "--unstable-bundle", ...config, ...externals, "--platform", "deno", "-o", out, entry],
        swamp,
      );
      if (bundled.code !== 0) {
        problems.push(`bundle ${name} (${mode}): deno bundle failed:\n${bundled.stderr}`);
        continue;
      }
      // `buno/polyfill`, the package export consumers preload (resolved here
      // by self-reference), exactly as consumers load it.
      const r = run([process.execPath, "--preload", "buno/polyfill", "test/swamp-compat/run_bundle.ts", out, mode]);
      let result: { ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] } | undefined;
      try {
        result = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");
      } catch {
        // reported below
      }
      if (!result) {
        problems.push(`bundle ${name} (${mode}): no result (exit ${r.code}):\n${r.stdout}${r.stderr}`);
        continue;
      }
      console.log(
        `bundle ${name} (${mode}): ${result.ok ? "OK" : "FAILED"} (${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks)`,
      );
      for (const c of result.checks.filter((c) => !c.ok)) {
        problems.push(`bundle ${name} (${mode}): ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
      }
    }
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

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p}`);
  console.log("swamp-compat: FAILED");
  process.exit(1);
}
console.log("swamp-compat: OK");
