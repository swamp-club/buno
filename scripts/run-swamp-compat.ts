#!/usr/bin/env bun
/**
 * Swamp compatibility check: the Phase 1 exit criterion's Swamp parts
 * (item 23, item 46 §6 Phase 1, §7.3).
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
 *
 * Usage: bun scripts/run-swamp-compat.ts [--swamp <dir>] [--deno <bin>] [--no-deno] [--require]
 *   --swamp    the Swamp checkout (default: ../swamp next to this repo)
 *   --no-deno  skip the Deno reference runs (contracts and test counts)
 *   --require  fail, instead of skipping steps 2–3, when the checkout is missing
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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
      // by self-reference), exactly as the Phase 1 exit criterion states.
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
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p}`);
  console.log("swamp-compat: FAILED");
  process.exit(1);
}
console.log("swamp-compat: OK");
