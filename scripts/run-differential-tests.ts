#!/usr/bin/env bun
/**
 * Differential test runner.
 *
 * 1. Runs every `*_test.ts` in test/differential/ under
 *      deno test -A --config test/differential/deno.json --junit-path=…
 *    and
 *      bun test --isolate --preload ./src/polyfill.ts --reporter=junit --reporter-outfile=…
 *    then compares per-test outcomes from the two JUnit reports. Any test
 *    whose outcome differs, that exists on only one runtime, or that fails on
 *    both is an error. Deno reports `t.step()` results as extra
 *    `parent > step` test cases; those are dropped because Bun runs steps
 *    inline.
 * 2. Runs test/parity/os_errors.ts on both runtimes (Deno.* vs node:* +
 *    mapError) and fails on any difference.
 *
 * Usage: bun scripts/run-differential-tests.ts [--keep] [--deno <bin>] [--only <substring>] [--timeout <s>]
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { type JUnitCase as Case, type JUnitOutcome as Outcome, parseJUnit } from "./lib/junit.ts";

const repo = resolve(import.meta.dir, "..");
const diffDir = join(repo, "test", "differential");

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const denoBin = option("--deno") ?? "deno";
const only = option("--only");
const keep = flag("--keep");

/** Drops Deno's `parent > step` entries (steps run inline under the bridge). */
function dropSteps(cases: Case[]): Case[] {
  const names = new Map<string, Set<string>>();
  for (const c of cases) {
    if (!names.has(c.file)) names.set(c.file, new Set());
    names.get(c.file)!.add(c.name);
  }
  return cases.filter((c) => {
    const tops = names.get(c.file)!;
    for (const top of tops) {
      if (top !== c.name && c.name.startsWith(`${top} > `)) return false;
    }
    return true;
  });
}

/**
 * Wall-clock limit per runtime invocation. Neither `deno test` nor the bridge
 * has a default per-test timeout, so a hung test would otherwise hang CI.
 */
const RUN_TIMEOUT_MS = Number(option("--timeout") ?? 600) * 1000;

function run(cmd: string[], cwd = repo): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
    timeout: RUN_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const killed = p.exitCode === null ? `\n(killed: exceeded the ${RUN_TIMEOUT_MS / 1000}s limit or signaled)` : "";
  return {
    code: p.exitCode ?? 1,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString() + killed,
  };
}

function listFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/_test\.ts$/.test(e.name)) out.push(p);
    }
  };
  walk(diffDir);
  return out
    .map((p) => relative(repo, p).replace(/\\/g, "/"))
    .filter((p) => !only || p.includes(only))
    .sort();
}

function junitDifferential(work: string): string[] {
  const problems: string[] = [];
  const files = listFiles();
  if (files.length === 0) return ["no test files found in test/differential/"];
  console.log(`differential: ${files.length} file(s): ${files.join(", ")}`);

  const denoXml = join(work, "deno.xml");
  const bunXml = join(work, "bun.xml");

  const d = run([
    denoBin,
    "test",
    "-A",
    "--config",
    "test/differential/deno.json",
    `--junit-path=${denoXml}`,
    ...files,
  ]);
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

  let denoCases: Case[] = [];
  let bunCases: Case[] = [];
  try {
    denoCases = dropSteps(parseJUnit(readFileSync(denoXml, "utf8"), "classname"));
  } catch {
    problems.push(`deno produced no JUnit report (exit ${d.code}):\n${d.stdout}\n${d.stderr}`);
  }
  try {
    bunCases = parseJUnit(readFileSync(bunXml, "utf8"), "file");
  } catch {
    problems.push(`bun produced no JUnit report (exit ${b.code}):\n${b.stdout}\n${b.stderr}`);
  }
  if (problems.length) return problems;

  const key = (c: Case) => `${c.file} :: ${c.name}`;
  const denoMap = new Map(denoCases.map((c) => [key(c), c]));
  const bunMap = new Map(bunCases.map((c) => [key(c), c]));
  for (const map of [denoMap, bunMap]) {
    if (map.size !== (map === denoMap ? denoCases : bunCases).length) {
      problems.push(`${map === denoMap ? "deno" : "bun"}: duplicate test names in a file`);
    }
  }

  const keys = [...new Set([...denoMap.keys(), ...bunMap.keys()])].sort();
  let same = 0;
  for (const k of keys) {
    const dc = denoMap.get(k);
    const bc = bunMap.get(k);
    if (!dc) {
      problems.push(`only on bun (${bc!.outcome}): ${k}`);
    } else if (!bc) {
      problems.push(`only on deno (${dc.outcome}): ${k}`);
    } else if (dc.outcome !== bc.outcome) {
      problems.push(
        `outcome differs: ${k}\n    deno: ${dc.outcome}${dc.message ? ` (${dc.message})` : ""}\n    bun:  ${bc.outcome}${bc.message ? ` (${bc.message})` : ""}`,
      );
    } else if (dc.outcome === "failed") {
      problems.push(`fails on both runtimes: ${k}\n    deno: ${dc.message}\n    bun:  ${bc.message}`);
    } else {
      same++;
    }
  }
  const count = (cs: Case[], o: Outcome) => cs.filter((c) => c.outcome === o).length;
  // A non-zero exit with no failing test is an error outside a test (a file
  // that throws at load, an unhandled rejection between tests): its tests are
  // missing from the report, on both runtimes when both fail the same way.
  for (const [name, r, cases] of [["deno", d, denoCases], ["bun", b, bunCases]] as const) {
    if (r.code !== 0 && count(cases, "failed") === 0) {
      problems.push(`${name} exited ${r.code} with no failing test (error outside a test?):\n${r.stdout}\n${r.stderr}`);
    }
  }
  console.log(
    `differential: deno ${count(denoCases, "passed")} passed / ${count(denoCases, "skipped")} skipped / ${count(denoCases, "failed")} failed; ` +
      `bun ${count(bunCases, "passed")} passed / ${count(bunCases, "skipped")} skipped / ${count(bunCases, "failed")} failed; ` +
      `${same}/${keys.length} identical`,
  );
  return problems;
}

function osErrorParity(): string[] {
  if (only && !"test/parity/os_errors.ts".includes(only)) return [];
  const script = "test/parity/os_errors.ts";
  const d = run([denoBin, "run", "-A", "--config", "test/differential/deno.json", script]);
  const b = run([process.execPath, script]);
  if (d.code !== 0) return [`os-error parity: deno failed (exit ${d.code}):\n${d.stderr}`];
  if (b.code !== 0) return [`os-error parity: bun failed (exit ${b.code}):\n${b.stderr}`];
  type R = { results: Record<string, unknown> };
  const dr = (JSON.parse(d.stdout) as R).results;
  const br = (JSON.parse(b.stdout) as R).results;
  const problems: string[] = [];
  let same = 0;
  let skipped = 0;
  for (const id of new Set([...Object.keys(dr), ...Object.keys(br)])) {
    const a = JSON.stringify(dr[id]);
    const c = JSON.stringify(br[id]);
    if (a !== c) problems.push(`os-error parity differs: ${id}\n    deno: ${a}\n    bun:  ${c}`);
    else if (dr[id] === "skipped") skipped++;
    else same++;
  }
  console.log(`os-error parity: ${same} identical, ${skipped} skipped on this platform, ${problems.length} different`);
  return problems;
}

const work = mkdtempSync(join(tmpdir(), "buno-diff-"));
let problems: string[] = [];
try {
  const dv = run([denoBin, "--version"]).stdout.split("\n")[0];
  console.log(`runtimes: ${dv}; bun ${Bun.version} (${Bun.revision.slice(0, 9)}); ${process.platform}-${process.arch}`);
  problems = [...junitDifferential(work), ...osErrorParity()];
} finally {
  if (keep) console.log(`reports kept in ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log("differential: OK");
