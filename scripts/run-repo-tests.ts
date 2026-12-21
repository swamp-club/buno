#!/usr/bin/env bun
/**
 * Runs a Swamp extension source repository's own tests twice, under Deno (the
 * baseline) and under Bun with buno (`bun test --preload src/polyfill.ts
 * --preload src/imports.ts`), and reports where they differ. A test that
 * passes under Deno and fails (or never runs) under buno points at a buno gap.
 *
 * 1. Shallow-clones the repository (https GitHub or Codeberg URLs only).
 * 2. Finds `*_test.*` / `*.test.*` files (ts, tsx, mts, js, mjs, jsx) outside
 *    node_modules and dot-directories, and groups them by project: the nearest
 *    directory with a deno.json(c) or package.json, else the repository root.
 * 3. Per group, with network but running none of the repository's code:
 *    `bun install --ignore-scripts` when it has a package.json with
 *    dependencies (both runtimes then see the same node_modules),
 *    `deno install --entrypoint` of the test files into a shared Deno cache,
 *    and `prepareExtensionDeps()` into a buno cache of its own. The group's
 *    Swamp extension sources (`extensions/**`, `extensionSources`) get both
 *    steps as well, separately: tests often import them by a path computed
 *    at run time (`await import(new URL(file, modelsDir).href)` over
 *    `extensions/models/`), which neither scan can follow. Without this,
 *    Deno's result would depend on what earlier runs left in the shared
 *    cache, and buno could not resolve their packages.
 * 4. Per group, the repository's code: `deno test -A --no-check --cached-only
 *    --reporter=tap` and the buno run, each with a JUnit report, inside a
 *    bubblewrap sandbox (scripts/lib/sandbox.ts): no home directory, a
 *    cleared environment, the clone writable and the shared Deno cache as a
 *    throwaway overlay. Both runs have network, as Deno has by default: buno
 *    fetches the tests' http(s) imports into a remote cache of its own, which
 *    Deno has already cached in step 3. `--no-sandbox` runs them directly.
 * 5. Compares the two JUnit reports per test (file + name), and lists every
 *    test with its outcome under each runtime (`tests`). Deno's JUnit files a
 *    test under the module that called `Deno.test` or `t.step` (a helper
 *    module, `@std/testing`'s BDD suite, `ext:cli/40_test.js`); its TAP output
 *    names the test file each test ran for, and the case is filed under that
 *    (`assignDenoOrigins`), as buno files it. Bun's JUnit lists only
 *    top-level tests; buno writes each `t.step` case (BDD `describe`/`it`
 *    included) to a `BUNO_STEP_REPORT` file, merged into buno's cases.
 *
 * Usage:
 *   bun scripts/run-repo-tests.ts <repo-url> [--deno <path>] [--group-timeout <s>] [--no-sandbox] [--keep] [--json]
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { prepareExtensionDeps, type PrepareExtensionDepsOptions, scanExtensionGraph } from "../src/imports/mod.ts";
import { removeBestEffort } from "./lib/fs_retry.ts";
import { assignDenoOrigins, type JUnitCase, type JUnitOutcome, parseDenoTap, parseJUnit, parseStepReport } from "./lib/junit.ts";
import { bwrapAvailable, sandboxCommand } from "./lib/sandbox.ts";

const REPO = resolve(import.meta.dir, "..");
const POLYFILL = join(REPO, "src", "polyfill.ts");
const IMPORTS = join(REPO, "src", "imports.ts");
const TEST_FILE = /(?:_test|\.test)\.(?:ts|tsx|mts|js|mjs|jsx)$/;
const SCRIPT_FILE = /\.(?:ts|tsx|mts|js|mjs|jsx)$/;
const CONFIGS = ["deno.json", "deno.jsonc", "package.json"];
const ALLOWED_REPO = /^https:\/\/(?:github\.com|codeberg\.org)\/[\w.-]+\/[\w.-]+?(?:\.git)?\/?$/;
const MESSAGE_LIMIT = 1500;
const OUTPUT_TAIL = 30;
/**
 * Deno's module cache shared by every run (BUNO_REPO_TESTS_DENO_DIR, default
 * under the user cache directory): filled outside the sandbox, a throwaway
 * overlay inside it.
 */
const DENO_DIR = process.env.BUNO_REPO_TESTS_DENO_DIR ??
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "buno-repo-tests", "deno");

export interface RunSummary {
  passed: number;
  failed: number;
  skipped: number;
  exitCode: number | null;
  timedOut: boolean;
  /** Set when the run produced no JUnit report: the tail of its output. */
  error?: string;
}

export interface Regression {
  file: string;
  name: string;
  /** buno's failure message, or why the test did not run under buno. */
  message: string;
}

/** One test as each runtime reported it: null when that runtime did not report it. */
export interface TestRecord {
  file: string;
  name: string;
  deno: JUnitOutcome | null;
  buno: JUnitOutcome | null;
  /** Deno's failure message, when it failed under Deno. */
  denoMessage?: string;
  /** buno's failure message, when it failed under buno. */
  bunoMessage?: string;
  /**
   * One runtime reported this file and name more times than the other did, and
   * the other reported it at least once: an extra copy (Deno lists every test of
   * some modules twice), not a test that runtime left out.
   */
  repeat?: true;
}

export interface GroupReport {
  /** Project directory, relative to the repository root ("." for the root). */
  dir: string;
  testFiles: number;
  /** Swamp extension sources (`extensions/**`) prepared alongside the tests, when there are any. */
  extensionFiles?: number;
  installError?: string;
  denoInstallError?: string;
  prepareError?: string;
  deno: RunSummary;
  buno: RunSummary;
  /** Passed under Deno, failed under buno. */
  regressions: Regression[];
  /** Passed under Deno, not reported by buno at all (the file did not load, or the test never ran). */
  missingInBuno: Regression[];
  /** Failed under Deno, passed under buno. */
  bunoOnlyPasses: number;
  /** Every test either runtime reported, in Deno's order, then buno's extras. */
  tests: TestRecord[];
}

export interface RepoReport {
  ok: boolean;
  repo: string;
  /** "bwrap" when the tests ran in the sandbox. */
  sandbox: "bwrap" | "none";
  denoVersion: string | null;
  bunVersion: string;
  commit: string | null;
  commitDate: string | null;
  testFiles: number;
  groups: GroupReport[];
  totals: { deno: Omit<RunSummary, "exitCode" | "timedOut" | "error">; buno: Omit<RunSummary, "exitCode" | "timedOut" | "error"> };
  regressions: number;
  missingInBuno: number;
  bunoOnlyPasses: number;
  error?: string;
  durationMs: number;
}

const truncate = (s: string, n = MESSAGE_LIMIT) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s);
const tailOf = (out: string) => out.trim().split("\n").slice(-OUTPUT_TAIL).join("\n");
const log = (msg: string) => process.stderr.write(`${msg}\n`);

async function exec(
  cmd: string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<{ code: number | null; out: string; stdout: string; timedOut: boolean }> {
  const proc = Bun.spawn({
    cmd,
    cwd: opts.cwd,
    env: { ...process.env, NO_COLOR: "1", DENO_NO_UPDATE_CHECK: "1", GIT_TERMINAL_PROMPT: "0", ...opts.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  return { code: proc.signalCode ? null : code, out: `${stdout}\n${stderr}`, stdout, timedOut: proc.signalCode === "SIGKILL" };
}

/** Files under `root` whose name passes `keep`, skipping node_modules and dot-directories; sorted. */
function walkFiles(root: string, keep: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && keep(e.name)) out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

/** Test files under `root`, skipping node_modules and dot-directories. */
export function findTests(root: string): string[] {
  return walkFiles(root, (name) => TEST_FILE.test(name));
}

/** Whether `path` is strictly below `dir`, by name. */
function below(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return !(rel === "" || rel.startsWith("..") || isAbsolute(rel));
}

/**
 * Whether `path` exists and its real path is strictly below `dir`'s: the
 * clone is untrusted, and a symlinked `extensions` or `modelsDir`
 * (`extensions -> /home/me`) must not lead the unsandboxed preparation into
 * host files.
 */
function realBelow(dir: string, path: string): boolean {
  try {
    return below(realpathSync(dir), realpathSync(path));
  } catch {
    return false;
  }
}

/** `.swamp.yaml`'s `modelsDir` in `dir`, when it names a directory inside `dir`. */
function swampModelsDir(dir: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(readFileSync(join(dir, ".swamp.yaml"), "utf8"));
  } catch {
    return undefined;
  }
  const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).modelsDir : undefined;
  if (typeof value !== "string" || value === "") return undefined;
  const abs = resolve(dir, value);
  return below(dir, abs) ? abs : undefined;
}

/**
 * The Swamp extension sources of the project in `dir`: script files under
 * `<dir>/extensions/` and under the directory `.swamp.yaml`'s `modelsDir`
 * names, as Swamp loads models from both (skipping node_modules,
 * dot-directories, declaration files and test files, which are entries
 * already). A directory whose real path leaves `dir` is skipped; the walk
 * itself does not follow symlinks.
 */
export function extensionSources(dir: string): string[] {
  const keep = (name: string) => SCRIPT_FILE.test(name) && !name.endsWith(".d.ts") && !TEST_FILE.test(name);
  const roots = [join(dir, "extensions"), swampModelsDir(dir)].filter((r): r is string => !!r && realBelow(dir, r));
  const files = new Set(roots.flatMap((r) => walkFiles(r, keep)));
  return [...files].sort();
}

/**
 * `prepareExtensionDeps(files)`, and when that fails, again over just the
 * files whose module graph parses: one source that does not parse fails the
 * whole scan, which would leave every other source's packages unprepared.
 * Returns the error messages (empty on success).
 */
export async function prepareSources(files: string[], options: PrepareExtensionDepsOptions): Promise<string[]> {
  const message = (err: unknown) => String((err as Error)?.message ?? err);
  try {
    await prepareExtensionDeps(files, options);
    return [];
  } catch (err) {
    const errors = [message(err)];
    const parsed = files.filter((f) => {
      try {
        scanExtensionGraph([f], options);
        return true;
      } catch {
        return false;
      }
    });
    if (parsed.length > 0 && parsed.length < files.length) {
      try {
        await prepareExtensionDeps(parsed, options);
      } catch (err2) {
        errors.push(message(err2));
      }
    }
    return errors;
  }
}

/** The nearest directory at or above `file` (within `root`) with a project config, else `root`. */
export function projectDir(file: string, root: string): string {
  for (let d = dirname(file); d.startsWith(root); d = dirname(d)) {
    if (CONFIGS.some((c) => existsSync(join(d, c)))) return d;
    if (d === root) break;
  }
  return root;
}

/** A JUnit case's file as a path relative to `dir`: Deno writes file URLs or `./` paths, Bun relative paths. */
function relFile(file: string, dir: string): string {
  let f = file.replace(/^file:\/\//, "");
  try {
    f = decodeURIComponent(f);
  } catch {
    // Keep it as written.
  }
  if (f.startsWith("/")) f = relative(dir, f);
  return f.replace(/\\/g, "/").replace(/^\.\//, "");
}

function readCases(xml: string, fileAttr: "classname" | "file", dir: string): JUnitCase[] | undefined {
  if (!existsSync(xml) || statSync(xml).size === 0) return undefined;
  return parseJUnit(readFileSync(xml, "utf8"), fileAttr).map((c) => ({ ...c, file: relFile(c.file, dir) }));
}

/**
 * Deno's cases, each filed under the test file it ran for: `tap` is the run's
 * `--reporter=tap` output, `testFiles` the group's test files relative to `dir`.
 */
export function readDenoCases(xml: string, tap: string, dir: string, testFiles: ReadonlySet<string>): JUnitCase[] | undefined {
  const cases = readCases(xml, "classname", dir);
  if (!cases) return undefined;
  const origins = parseDenoTap(tap, (m) => testFiles.has(relFile(m, dir))).map((t) => ({ ...t, origin: relFile(t.origin, dir) }));
  return assignDenoOrigins(cases, origins, testFiles);
}

/**
 * buno's cases: its JUnit cases, then the step cases from its
 * `BUNO_STEP_REPORT` file (`stepReport`) that belong to the group's test files
 * (`testFiles`, relative to `dir`). A nested `deno test` run under buno
 * inherits the variable; its records are for other files and are dropped.
 */
export function readBunoCases(xml: string, stepReport: string, dir: string, testFiles: ReadonlySet<string>): JUnitCase[] | undefined {
  const cases = readCases(xml, "file", dir);
  if (!cases) return undefined;
  if (!existsSync(stepReport)) return cases;
  // The records name the test file by its real path (Bun.main): `dir` may sit
  // below a symlink (macOS's /var -> /private/var temporary directory).
  let realDir = dir;
  try {
    realDir = realpathSync(dir);
  } catch {
    // Keep `dir`.
  }
  const fileOf = (file: string) => {
    const f = relFile(file, dir);
    return testFiles.has(f) || realDir === dir ? f : relFile(file, realDir);
  };
  const steps = parseStepReport(readFileSync(stepReport, "utf8"))
    .map((c) => ({ ...c, file: fileOf(c.file) }))
    .filter((c) => testFiles.has(c.file));
  return [...cases, ...steps];
}

function summarize(cases: JUnitCase[] | undefined, r: { code: number | null; out: string; timedOut: boolean }): RunSummary {
  const s: RunSummary = { passed: 0, failed: 0, skipped: 0, exitCode: r.code, timedOut: r.timedOut };
  for (const c of cases ?? []) s[c.outcome]++;
  if (!cases) s.error = truncate(tailOf(r.out) || "no JUnit report", 4000);
  return s;
}

/**
 * Deno-vs-buno differences, test by test, paired as `mergeCases` pairs them
 * (so the counts agree with the `tests` listing for duplicate names too).
 */
export function compare(deno: JUnitCase[], buno: JUnitCase[]): Pick<GroupReport, "regressions" | "missingInBuno" | "bunoOnlyPasses"> {
  const bunoFiles = new Set(buno.map((c) => c.file));
  const regressions: Regression[] = [];
  const missingInBuno: Regression[] = [];
  let bunoOnlyPasses = 0;
  for (const t of mergeCases(deno, buno)) {
    if (t.repeat) continue;
    if (t.deno === "passed") {
      if (t.buno === "failed") regressions.push({ file: t.file, name: t.name, message: t.bunoMessage ?? "" });
      else if (t.buno === null) {
        missingInBuno.push({
          file: t.file,
          name: t.name,
          message: bunoFiles.has(t.file) ? "not reported by buno" : "buno reported nothing for this file",
        });
      }
    } else if (t.deno === "failed" && t.buno === "passed") bunoOnlyPasses++;
  }
  return { regressions, missingInBuno, bunoOnlyPasses };
}

/**
 * Every test either runtime reported, paired by file and name. A name that
 * appears more than once in a file (generated tests) pairs in order; copies
 * left over when the other runtime reported that name fewer times, but at least
 * once, are marked `repeat`.
 */
export function mergeCases(deno: JUnitCase[], buno: JUnitCase[]): TestRecord[] {
  const key = (c: JUnitCase) => `${c.file}\0${c.name}`;
  const bunoQueue = new Map<string, JUnitCase[]>();
  for (const c of buno) bunoQueue.set(key(c), [...(bunoQueue.get(key(c)) ?? []), c]);
  const denoKeys = new Set(deno.map(key));
  const bunoKeys = new Set(bunoQueue.keys());
  const record = (d: JUnitCase | undefined, b: JUnitCase | undefined): TestRecord => {
    const c = (d ?? b)!;
    const r: TestRecord = { file: c.file, name: c.name, deno: d?.outcome ?? null, buno: b?.outcome ?? null };
    if (d?.outcome === "failed") r.denoMessage = truncate(d.message ?? "");
    if (b?.outcome === "failed") r.bunoMessage = truncate(b.message ?? "");
    if ((d && !b && bunoKeys.has(key(d))) || (b && !d && denoKeys.has(key(b)))) r.repeat = true;
    return r;
  };
  const out = deno.map((d) => record(d, bunoQueue.get(key(d))?.shift()));
  for (const rest of bunoQueue.values()) for (const b of rest) out.push(record(undefined, b));
  return out;
}

function hasDependencies(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    return ["dependencies", "devDependencies", "peerDependencies"].some(
      (k) => typeof pkg[k] === "object" && pkg[k] !== null && Object.keys(pkg[k] as object).length > 0,
    );
  } catch {
    return false;
  }
}

async function runGroup(
  dir: string,
  root: string,
  files: string[],
  work: string,
  index: number,
  deno: string,
  timeoutMs: number,
  sandbox: boolean,
): Promise<GroupReport> {
  const rel = files.map((f) => `./${relative(dir, f).replace(/\\/g, "/")}`);
  const report: Partial<GroupReport> = { dir: relative(root, dir) || ".", testFiles: files.length };
  const denoEnv = { DENO_DIR };
  // A Bun install cache inside `work`: Bun hardlinks node_modules files from its
  // cache, and the sandbox can write to them, so the user's cache stays out of reach.
  const bunInstallEnv = { BUN_INSTALL_CACHE_DIR: join(work, "bun-install-cache") };

  // Preparation, with network: none of it runs the repository's code.
  if (hasDependencies(dir) && !existsSync(join(dir, "node_modules"))) {
    // In the sandbox with network: a `file:` or `link:` dependency
    // ("file:/home/me/.ssh") must not copy host files into the clone, where the
    // tests could read them.
    const installCmd = [process.execPath, "install", "--ignore-scripts", "--no-save"];
    const i = await exec(
      sandbox ? sandboxCommand(installCmd, { writable: [work], net: true, env: bunInstallEnv, cwd: dir }) : installCmd,
      { cwd: dir, env: bunInstallEnv, timeoutMs },
    );
    if (i.code !== 0) report.installError = truncate(tailOf(i.out), 4000);
  }
  const di = await exec([deno, "install", "--entrypoint", ...rel], { cwd: dir, env: denoEnv, timeoutMs });
  if (di.code !== 0) report.denoInstallError = truncate(tailOf(di.out), 4000);
  const cacheDir = join(work, `buno-cache-${index}`);
  try {
    await prepareExtensionDeps(files, { cacheDir, env: bunInstallEnv });
  } catch (err) {
    report.prepareError = truncate(String((err as Error)?.message ?? err), 4000);
  }
  // The extension sources, in calls of their own so that a failure among
  // them (a helper that does not parse, a package that does not install)
  // leaves the test files' packages prepared. prepareExtensionDeps merges
  // into the cache's alias map.
  const ext = extensionSources(dir);
  if (ext.length > 0) {
    report.extensionFiles = ext.length;
    const extRel = ext.map((f) => `./${relative(dir, f).replace(/\\/g, "/")}`);
    const append = (prev: string | undefined, msg: string) =>
      truncate([prev, `extension sources: ${msg}`].filter(Boolean).join("\n"), 4000);
    const de = await exec([deno, "install", "--entrypoint", ...extRel], { cwd: dir, env: denoEnv, timeoutMs });
    if (de.code !== 0) report.denoInstallError = append(report.denoInstallError, tailOf(de.out));
    const errors = await prepareSources(ext, { cacheDir, env: bunInstallEnv });
    if (errors.length > 0) report.prepareError = append(report.prepareError, errors.join("\n"));
  }

  // The repository's code: in the sandbox, with network for both runtimes so
  // the comparison stays fair (buno needs it for http(s) imports, which it
  // fetches at load time; Deno loads them from the cache filled above).
  const inSandbox = (cmd: string[], env: Record<string, string>) =>
    sandbox
      ? sandboxCommand(cmd, { writable: [work], overlays: [DENO_DIR], net: true, env, cwd: dir })
      : cmd;
  const denoXml = join(work, `deno-${index}.xml`);
  const d = await exec(
    inSandbox([deno, "test", "-A", "--no-check", "--cached-only", "--reporter=tap", `--junit-path=${denoXml}`, ...rel], denoEnv),
    { cwd: dir, env: denoEnv, timeoutMs },
  );
  const testFiles = new Set(rel.map((f) => relFile(f, dir)));
  const denoCases = readDenoCases(denoXml, d.stdout, dir, testFiles);

  // A remote cache turns buno's http(s) imports on (they are opt-in).
  const bunoSteps = join(work, `buno-steps-${index}.jsonl`);
  // bunInstallEnv: packages a test imports that were not prepared are
  // installed when the import runs, and only `work` is writable in the sandbox.
  const bunoEnv = {
    ...bunInstallEnv,
    BUNO_IMPORTS_CACHE_DIR: cacheDir,
    BUNO_REMOTE_CACHE_DIR: join(work, `buno-remote-${index}`),
    BUNO_STEP_REPORT: bunoSteps,
  };
  const bunoXml = join(work, `buno-${index}.xml`);
  const b = await exec(
    inSandbox([
      process.execPath,
      "test",
      "--no-install",
      "--isolate",
      "--preload",
      POLYFILL,
      "--preload",
      IMPORTS,
      "--reporter=junit",
      `--reporter-outfile=${bunoXml}`,
      ...rel,
    ], bunoEnv),
    { cwd: dir, env: bunoEnv, timeoutMs },
  );
  const bunoCases = readBunoCases(bunoXml, bunoSteps, dir, testFiles);

  return {
    ...report,
    deno: summarize(denoCases, d),
    buno: summarize(bunoCases, b),
    ...compare(denoCases ?? [], bunoCases ?? []),
    tests: mergeCases(denoCases ?? [], bunoCases ?? []),
  } as GroupReport;
}

function denoBinary(given: string | undefined): string {
  const home = process.env.HOME ?? "";
  const candidates = [given, process.env.DENO_BIN, Bun.which("deno") ?? undefined, join(home, ".swamp", "deno", "deno")];
  for (const c of candidates) if (c && (c.includes("/") ? existsSync(c) : Bun.which(c))) return c;
  throw new Error("No deno binary: pass --deno <path>, set DENO_BIN, or install swamp (~/.swamp/deno/deno)");
}

export async function runRepoTests(
  url: string,
  options: { deno?: string; groupTimeoutSeconds?: number; keep?: boolean; sandbox?: boolean } = {},
): Promise<RepoReport> {
  const started = performance.now();
  const report: RepoReport = {
    ok: false,
    repo: url,
    sandbox: options.sandbox === false ? "none" : "bwrap",
    denoVersion: null,
    bunVersion: Bun.version,
    commit: null,
    commitDate: null,
    testFiles: 0,
    groups: [],
    totals: { deno: { passed: 0, failed: 0, skipped: 0 }, buno: { passed: 0, failed: 0, skipped: 0 } },
    regressions: 0,
    missingInBuno: 0,
    bunoOnlyPasses: 0,
    durationMs: 0,
  };
  const work = mkdtempSync(join(tmpdir(), "buno-repo-tests-"));
  try {
    if (!ALLOWED_REPO.test(url)) throw new Error(`Not an https GitHub or Codeberg repository URL: ${url}`);
    const deno = denoBinary(options.deno);
    const dv = await exec([deno, "--version"], { cwd: work });
    report.denoVersion = /deno (\S+)/.exec(dv.out)?.[1] ?? null;
    const sandbox = options.sandbox !== false;
    if (sandbox && !bwrapAvailable()) throw new Error("bwrap (bubblewrap) is not installed: install it, or pass --no-sandbox");
    const timeoutMs = (options.groupTimeoutSeconds ?? 300) * 1000;
    const root = join(work, "repo");
    log(`clone ${url}`);
    const c = await exec(["git", "clone", "--depth", "1", "--quiet", "--", url, root], { cwd: work, timeoutMs });
    if (c.code !== 0) throw new Error(`git clone failed (exit ${c.code}): ${tailOf(c.out)}`);
    const head = await exec(["git", "log", "-1", "--format=%H %cI"], { cwd: root });
    [report.commit, report.commitDate] = head.out.trim().split(/\s+/).map((s) => s || null) as [string, string];

    const tests = findTests(root);
    report.testFiles = tests.length;
    const groups = new Map<string, string[]>();
    for (const t of tests) {
      const dir = projectDir(t, root);
      groups.set(dir, [...(groups.get(dir) ?? []), t]);
    }
    let i = 0;
    for (const [dir, files] of groups) {
      log(`group ${relative(root, dir) || "."}: ${files.length} test file(s)`);
      const g = await runGroup(dir, root, files, work, i++, deno, timeoutMs, sandbox);
      report.groups.push(g);
      for (const k of ["passed", "failed", "skipped"] as const) {
        report.totals.deno[k] += g.deno[k];
        report.totals.buno[k] += g.buno[k];
      }
      report.regressions += g.regressions.length;
      report.missingInBuno += g.missingInBuno.length;
      report.bunoOnlyPasses += g.bunoOnlyPasses;
    }
    report.ok = true;
  } catch (err) {
    report.error = truncate(String((err as Error)?.message ?? err), 4000);
  } finally {
    report.durationMs = Math.round(performance.now() - started);
    if (options.keep) log(`kept ${work}`);
    else removeBestEffort(work);
  }
  return report;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      deno: { type: "string" },
      "group-timeout": { type: "string" },
      keep: { type: "boolean" },
      "no-sandbox": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log("Usage: bun scripts/run-repo-tests.ts <repo-url> [--deno <path>] [--group-timeout <s>] [--no-sandbox] [--keep] [--json]");
    process.exit(values.help ? 0 : 2);
  }
  const report = await runRepoTests(positionals[0]!, {
    deno: values.deno,
    groupTimeoutSeconds: values["group-timeout"] ? Number(values["group-timeout"]) : undefined,
    keep: values.keep,
    sandbox: !values["no-sandbox"],
  });
  if (values.json) {
    // A pipe takes the report in chunks, and process.exit drops what is still
    // queued: wait for the write to finish (reports with every test run to MBs).
    await new Promise<void>((done) => process.stdout.write(`${JSON.stringify(report)}\n`, () => done()));
  }
  else {
    const t = report.totals;
    console.log(`${report.repo} @ ${report.commit ?? "?"}: ${report.testFiles} test files in ${report.groups.length} group(s), sandbox: ${report.sandbox}`);
    console.log(`  deno: ${t.deno.passed} passed, ${t.deno.failed} failed, ${t.deno.skipped} skipped`);
    console.log(`  buno: ${t.buno.passed} passed, ${t.buno.failed} failed, ${t.buno.skipped} skipped`);
    console.log(`  regressions: ${report.regressions}, missing in buno: ${report.missingInBuno}, buno-only passes: ${report.bunoOnlyPasses}`);
    if (report.error) console.log(`  error: ${report.error}`);
  }
  process.exit(report.ok ? 0 : 1);
}
