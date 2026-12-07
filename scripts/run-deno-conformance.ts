#!/usr/bin/env bun
/**
 * Upstream Deno unit conformance runner.
 *
 *  1. Sparse-checks-out `tests/unit/` and the manifest's fixture paths from
 *     denoland/deno at the pinned tag into `.cache/deno/<tag>/` (git-ignored,
 *     inside the repo so bare `@std/*` specifiers resolve through buno's
 *     pinned devDependencies).
 *  2. Compiles conformance/deno_cli.ts to `<cache>/bin/deno` (the target of
 *     the conformance preload's `Deno.execPath()` override).
 *  3. Runs each allowlisted file in its own process from the cache root:
 *       bun test --preload <abs>/conformance/preload.ts --timeout 60000 ./tests/unit/<file>
 *     under a per-file wall-clock limit.
 *  4. Enforces conformance/deno-unit-manifest.json: fails on any failure
 *     without an entry, any `expected-fail` entry that passes (or times
 *     out), any entry naming a test that no longer exists, and any file that
 *     crashes or exceeds its time limit.
 *  5. Prints a per-subsystem scorecard and writes it to
 *     `.cache/conformance/scorecard.{json,md}`.
 *
 * Usage:
 *   bun scripts/run-deno-conformance.ts [options]
 *     --file <name>         run only this allowlisted file (repeatable)
 *     --phase <n>           run only files of this phase
 *     --run-skipped         audit mode: also run `skip` entries (not permission-model)
 *     --triage <file>       list tests in tests/unit/<file> that deny permissions or
 *                           mention NotCapable, then exit (file need not be allowlisted)
 *     --no-fetch            do not touch the checkout
 *     --file-timeout <s>    per-file wall-clock limit in seconds (default 600)
 *     --test-timeout <ms>   per-test timeout in ms (default 60000)
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Manifest, ruleFor, type TestRule, validateManifest } from "../conformance/manifest.ts";
import { parseJUnit } from "./lib/junit.ts";
import { triageFile } from "./lib/triage.ts";

const repo = resolve(import.meta.dir, "..");
const manifestPath = join(repo, "conformance", "deno-unit-manifest.json");
const preloadPath = join(repo, "conformance", "preload.ts");

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const options = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]!] : []));
const option = (n: string) => options(n)[0];

const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
const cacheRoot = join(repo, ".cache", "deno", manifest.deno);
const exe = process.platform === "win32" ? ".exe" : "";
const launcher = join(cacheRoot, "bin", `deno${exe}`);
const outDir = join(repo, ".cache", "conformance");

function sh(cmd: string[], cwd = repo, quiet = false): string {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${p.exitCode}):\n${p.stderr.toString()}`);
  }
  if (!quiet) process.stderr.write(p.stderr.toString());
  return p.stdout.toString();
}

/** Step 1: pinned sparse checkout. */
function ensureCheckout(): void {
  const patterns = ["/tests/unit/", ...manifest.fixtures.map((f) => `/${f.replace(/^\//, "")}`)];
  if (!existsSync(join(cacheRoot, ".git"))) {
    console.log(`fetching ${manifest.repository} ${manifest.deno} into ${cacheRoot}`);
    mkdirSync(join(cacheRoot, ".."), { recursive: true });
    sh([
      "git", "clone", "--depth", "1", "--filter=blob:none", "--no-checkout",
      "--branch", manifest.deno, manifest.repository, cacheRoot,
    ], repo, true);
  }
  const git = (...a: string[]) => sh(["git", "-c", "core.symlinks=true", "-C", cacheRoot, ...a], repo, true);
  const tag = git("describe", "--tags", "--exact-match", "HEAD").trim();
  if (tag !== manifest.deno) {
    throw new Error(`checkout at ${cacheRoot} is ${tag}, manifest pins ${manifest.deno}; delete it to refetch`);
  }
  git("sparse-checkout", "set", "--no-cone", ...patterns);
  git("checkout");
}

/**
 * Step 2: compile the `deno eval` / `deno run` launcher.
 * `--compile-autoload-package-json` is required: without it, Bun 1.4.5
 * standalone executables do not resolve bare specifiers (`@std/assert`)
 * from on-disk modules at all, and runtime `onResolve` plugins do not fire.
 */
function buildLauncher(): void {
  mkdirSync(join(cacheRoot, "bin"), { recursive: true });
  sh([
    process.execPath, "build", "--compile", "--compile-autoload-package-json",
    join(repo, "conformance", "deno_cli.ts"),
    "--outfile", launcher,
  ], repo, true);
}

type Outcome = "passed" | "expected-fail" | "skipped" | "failed";

interface TestResult {
  file: string;
  name: string;
  outcome: Outcome;
  tag?: string;
  problem?: string;
}

interface FileResult {
  file: string;
  subsystem: string;
  phase: number;
  tests: TestResult[];
  problems: string[];
  seconds: number;
}

/** Reads a pipe as it arrives, so the text read so far survives an abandoned wait. */
function collect(stream: ReadableStream<Uint8Array>): { state: { text: string }; done: Promise<void> } {
  const state = { text: "" };
  const decoder = new TextDecoder();
  const done = (async () => {
    for await (const chunk of stream) state.text += decoder.decode(chunk, { stream: true });
    state.text += decoder.decode();
  })().catch(() => {});
  return { state, done };
}

/** Step 3–4: run one allowlisted file and judge it against the manifest. */
async function runFile(file: string, runSkipped: boolean, fileTimeoutS: number, testTimeoutMs: number): Promise<FileResult> {
  const entry = manifest.files[file]!;
  const work = mkdtempSync(join(tmpdir(), "buno-conf-"));
  const junit = join(work, "junit.xml");
  const started = performance.now();
  const proc = Bun.spawn([
    process.execPath, "test",
    "--preload", preloadPath,
    "--timeout", String(testTimeoutMs),
    "--reporter=junit", `--reporter-outfile=${junit}`,
    `./tests/unit/${file}`,
  ], {
    cwd: cacheRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      NO_COLOR: "1",
      // Upstream trusts its test root CA (tests that open wss:// or https://
      // to localhost without caCerts pass only then); Bun reads this variable.
      NODE_EXTRA_CA_CERTS: join(cacheRoot, "tests", "testdata", "tls", "RootCA.pem"),
      BUNO_CONFORMANCE_MANIFEST: manifestPath,
      BUNO_CONFORMANCE_FILE: file,
      BUNO_CONFORMANCE_DENO_BIN: launcher,
      BUNO_CONFORMANCE_POLYFILL: join(repo, "src", "polyfill.ts"),
      BUNO_CONFORMANCE_TIMEOUT: String(testTimeoutMs),
      BUNO_CONFORMANCE_RUN_SKIPPED: runSkipped ? "1" : "0",
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, fileTimeoutS * 1000);
  const out = collect(proc.stdout);
  const err = collect(proc.stderr);
  const code = await proc.exited;
  clearTimeout(timer);
  // A grandchild (e.g. a `deno` launcher a test spawned with inherited
  // stderr) can hold the pipes open after bun test exits or is killed, so the
  // wait for EOF is bounded; whatever was read so far is kept.
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([out.done, err.done]),
    new Promise<void>((r) => {
      graceTimer = setTimeout(r, 5_000);
    }),
  ]);
  clearTimeout(graceTimer);
  const stdout = out.state.text;
  const stderr = err.state.text;
  const seconds = (performance.now() - started) / 1000;

  const result: FileResult = {
    file,
    subsystem: entry.subsystem,
    phase: entry.phase,
    tests: [],
    problems: [],
    seconds,
  };
  if (timedOut) {
    result.problems.push(`${file}: exceeded the ${fileTimeoutS}s per-file limit`);
  }
  let xml: string | undefined;
  try {
    xml = readFileSync(junit, "utf8");
  } catch {
    result.problems.push(`${file}: no JUnit report (exit ${code})\n${tail(stdout + stderr)}`);
  }
  rmSync(work, { recursive: true, force: true });
  if (!xml) return result;

  const cases = parseJUnit(xml, "file");
  const seen = new Set<string>();
  for (const c of cases) {
    seen.add(c.name);
    const rule: TestRule | undefined = ruleFor(entry, c.name);
    const r: TestResult = { file, name: c.name, outcome: "passed", tag: rule?.tag };
    if (!rule) {
      if (c.outcome === "passed") r.outcome = "passed";
      else if (c.outcome === "skipped") {
        // Declared `ignore` upstream (or Deno.test.ignore).
        r.outcome = "skipped";
        r.tag = "upstream-ignore";
      } else {
        r.outcome = "failed";
        r.problem = `unexpected failure: ${file} › ${c.name}${c.message ? `\n      ${c.message}` : ""}`;
      }
    } else if (rule.status === "expected-fail") {
      // Registered through test.failing: Bun reports "passed" when the test
      // failed as expected, and "failed" when it passed (or timed out).
      if (c.outcome === "passed") r.outcome = "expected-fail";
      else if (c.outcome === "skipped") {
        r.outcome = "skipped";
        r.tag = "upstream-ignore";
      } else {
        r.outcome = "failed";
        r.problem = `expected-fail entry did not fail as expected (it now passes, or it timed out): ${file} › ${c.name} [${rule.tag}]`;
      }
    } else if (runSkipped && rule.tag !== "permission-model") {
      // Audit mode: the entry ran; it still counts as skipped, and a pass is
      // reported so the entry can be reconsidered.
      r.outcome = "skipped";
      if (c.outcome === "passed") r.problem = `audit: skip entry now passes: ${file} › ${c.name} [${rule.tag}]`;
    } else {
      r.outcome = "skipped";
      if (c.outcome !== "skipped") {
        r.outcome = "failed";
        r.problem = `skip entry was executed: ${file} › ${c.name}`;
      }
    }
    result.tests.push(r);
  }
  for (const name of Object.keys(entry.tests)) {
    if (!seen.has(name)) result.problems.push(`stale manifest entry (no such test): ${file} › ${name}`);
  }
  if (cases.length === 0) result.problems.push(`${file}: no tests were registered (exit ${code})\n${tail(stdout + stderr)}`);
  // A non-zero exit with no failing test means an error outside a test
  // (top-level throw, unhandled rejection between tests).
  if (code !== 0 && !timedOut && cases.length > 0 && !result.tests.some((t) => t.outcome === "failed")) {
    result.problems.push(`${file}: bun test exited ${code} with no failing test (error outside a test?)\n${tail(stdout + stderr)}`);
  }
  return result;
}

function tail(s: string, lines = 30): string {
  return s.trim().split("\n").slice(-lines).map((l) => `      ${l}`).join("\n");
}

interface SubsystemScore {
  subsystem: string;
  files: number;
  passed: number;
  expectedFail: Record<string, number>;
  skipped: Record<string, number>;
  failed: number;
  total: number;
}

function scorecard(results: FileResult[]): SubsystemScore[] {
  const by = new Map<string, SubsystemScore>();
  for (const f of results) {
    let s = by.get(f.subsystem);
    if (!s) {
      s = { subsystem: f.subsystem, files: 0, passed: 0, expectedFail: {}, skipped: {}, failed: 0, total: 0 };
      by.set(f.subsystem, s);
    }
    s.files++;
    for (const t of f.tests) {
      s.total++;
      if (t.outcome === "passed") s.passed++;
      else if (t.outcome === "failed") s.failed++;
      else if (t.outcome === "expected-fail") s.expectedFail[t.tag!] = (s.expectedFail[t.tag!] ?? 0) + 1;
      else s.skipped[t.tag ?? "untagged"] = (s.skipped[t.tag ?? "untagged"] ?? 0) + 1;
    }
  }
  return [...by.values()].sort((a, b) => a.subsystem.localeCompare(b.subsystem));
}

function fmtTags(r: Record<string, number>): string {
  const e = Object.entries(r);
  if (!e.length) return "0";
  const n = e.reduce((a, [, v]) => a + v, 0);
  return `${n} (${e.map(([k, v]) => `${k} ${v}`).join(", ")})`;
}

function renderMarkdown(scores: SubsystemScore[], meta: Record<string, string>): string {
  const lines = [
    `# buno upstream Deno conformance scorecard`,
    "",
    ...Object.entries(meta).map(([k, v]) => `- **${k}:** ${v}`),
    "",
    "| Subsystem | Files | Passed | Expected-fail by tag | Skipped by tag | Failed | Total | Score |",
    "|---|---|---|---|---|---|---|---|",
  ];
  const sum = { files: 0, passed: 0, failed: 0, total: 0, xf: {} as Record<string, number>, sk: {} as Record<string, number> };
  for (const s of scores) {
    const pct = s.total ? ((100 * s.passed) / s.total).toFixed(1) : "0.0";
    lines.push(`| ${s.subsystem} | ${s.files} | ${s.passed} | ${fmtTags(s.expectedFail)} | ${fmtTags(s.skipped)} | ${s.failed} | ${s.total} | ${pct}% |`);
    sum.files += s.files;
    sum.passed += s.passed;
    sum.failed += s.failed;
    sum.total += s.total;
    for (const [k, v] of Object.entries(s.expectedFail)) sum.xf[k] = (sum.xf[k] ?? 0) + v;
    for (const [k, v] of Object.entries(s.skipped)) sum.sk[k] = (sum.sk[k] ?? 0) + v;
  }
  const pct = sum.total ? ((100 * sum.passed) / sum.total).toFixed(1) : "0.0";
  lines.push(`| **all** | ${sum.files} | ${sum.passed} | ${fmtTags(sum.xf)} | ${fmtTags(sum.sk)} | ${sum.failed} | ${sum.total} | ${pct}% |`);
  return lines.join("\n") + "\n";
}

async function main(): Promise<number> {
  const schema = validateManifest(manifest);
  if (schema.length) {
    console.error(`manifest invalid:\n- ${schema.join("\n- ")}`);
    return 1;
  }

  if (!flag("--no-fetch")) ensureCheckout();

  const triage = option("--triage");
  if (triage) {
    const path = join(cacheRoot, "tests", "unit", triage);
    const found = triageFile(readFileSync(path, "utf8"));
    console.log(`${triage}: ${found.length} test(s) to triage (permission-model candidates)`);
    for (const t of found) console.log(`- ${JSON.stringify(t.name)} (line ${t.line}): ${t.reasons.join("; ")}`);
    return 0;
  }

  buildLauncher();

  const onlyFiles = options("--file");
  const phase = option("--phase");
  const files = Object.keys(manifest.files).filter((f) =>
    (onlyFiles.length === 0 || onlyFiles.includes(f)) &&
    (phase === undefined || manifest.files[f]!.phase === Number(phase))
  );
  for (const f of onlyFiles) {
    if (!manifest.files[f]) {
      console.error(`${f} is not allowlisted in the manifest`);
      return 1;
    }
  }
  const runSkipped = flag("--run-skipped");
  const fileTimeout = Number(option("--file-timeout") ?? 600);
  const testTimeout = Number(option("--test-timeout") ?? 60_000);

  const results: FileResult[] = [];
  for (const f of files) {
    const r = await runFile(f, runSkipped, fileTimeout, testTimeout);
    const n = (o: Outcome) => r.tests.filter((t) => t.outcome === o).length;
    console.log(
      `${f}: ${n("passed")} passed, ${n("expected-fail")} expected-fail, ${n("skipped")} skipped, ${n("failed")} failed (${r.seconds.toFixed(1)}s)`,
    );
    results.push(r);
  }

  const problems = results.flatMap((r) => [
    ...r.problems,
    ...r.tests.flatMap((t) => (t.problem ? [t.problem] : [])),
  ]);
  const auditNotes = problems.filter((p) => p.startsWith("audit:"));
  const failures = problems.filter((p) => !p.startsWith("audit:"));

  const scores = scorecard(results);
  const meta = {
    "Deno tag": manifest.deno,
    "Bun": `${Bun.version} (${Bun.revision.slice(0, 9)})`,
    "Platform": `${process.platform}-${process.arch}`,
    "Date": new Date().toISOString().slice(0, 10),
    "Mode": runSkipped ? "audit (--run-skipped)" : "enforce",
    "Files": files.join(", "),
  };
  const md = renderMarkdown(scores, meta);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "scorecard.md"), md);
  writeFileSync(
    join(outDir, "scorecard.json"),
    JSON.stringify({ meta, subsystems: scores, files: results }, null, 2) + "\n",
  );
  console.log(`\n${md}`);
  console.log(`scorecard written to ${join(outDir, "scorecard.md")} and scorecard.json`);

  if (auditNotes.length) console.log(`\naudit notes:\n- ${auditNotes.join("\n- ")}`);
  if (failures.length) {
    console.error(`\n${failures.length} conformance problem(s):\n- ${failures.join("\n- ")}`);
    return 1;
  }
  console.log("conformance: OK (zero unexpected failures)");
  return 0;
}

process.exit(await main());
