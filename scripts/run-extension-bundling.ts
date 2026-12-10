#!/usr/bin/env bun
/**
 * Deno-free extension bundling check: Swamp extensions bundled and run with
 * `Bun.build()` + `buno/imports`, never with a `deno` binary.
 *
 * 0. No deno: a `deno` trap (a script that records the call and exits 127)
 *    goes first on PATH, and PATH directories holding a deno executable but
 *    no bun are dropped. Any `deno` invocation fails the run.
 * 1. Swamp bundles (needs a Swamp checkout): every extension entry point
 *    under `<swamp>/extensions/` (the entry selection of
 *    run-swamp-compat.ts) gets its packages from `prepareExtensionDeps()`
 *    (cache: .cache/extension-bundling/swamp-cache), is bundled by
 *    `Bun.build({ target: "bun", format: "esm" })` with
 *    `createDenoImportsPlugin()` twice (zod external as Swamp spells it, and
 *    self-contained), and each bundle runs under
 *    `bun --preload buno/polyfill test/swamp-compat/run_bundle.ts`.
 * 2. Swamp extension tests (needs a Swamp checkout): `<swamp>/extensions` is
 *    copied to a temporary directory outside buno's reach, with Swamp's
 *    deno.json import map; `prepareExtensionDeps()` installs what the tests
 *    import, and every `*_test.ts` runs with `bun test --isolate --preload
 *    src/polyfill.ts --preload src/imports.ts`. Every file must be reported,
 *    every test must pass, and the counts must equal the run-swamp-compat.ts
 *    step 3 run (polyfill only, packages from buno's devDependencies).
 * 3. Synthetic extensions (test/bun-only/fixtures/imports/e2e/, copied to a
 *    temporary directory with no deno.json, package.json or node_modules
 *    above it): inline `npm:` + `jsr:` imports with no config; two
 *    extensions needing conflicting versions of the same packages, sharing
 *    one cache and loaded in one process; a remote TypeScript module from a
 *    local server (redirect, relative import, cache hit, cache-only).
 * 4. Startup: src/polyfill.ts and src/index.ts never statically reach
 *    src/imports; `bun --preload` timings are printed for information.
 * 5. External consumer: a project outside the repo depending on the
 *    `bun pm pack` tarball resolves `buno/imports` and `buno/imports/api`,
 *    runs `prepareExtensionDeps()` + `Bun.build()`, and runs
 *    `buno sync --check` through the package's bin.
 *
 * Needs the npm registry and https://npm.jsr.io (packages are installed for
 * real). Usage:
 *   bun scripts/run-extension-bundling.ts [--swamp <dir>] [--require] [--keep]
 *   --swamp    the Swamp checkout (default: ../swamp next to this repo)
 *   --require  fail, instead of skipping steps 1–2, when the checkout is missing
 *   --keep     keep the temporary directory (its path is printed)
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import {
  createDenoImportsPlugin,
  type DenoImportsOptions,
  findDenoConfig,
  installName,
  parseJsonc,
  parsePackageSpecifier,
  prepareExtensionDeps,
} from "../src/imports/mod.ts";
import { removeBestEffort, removeRetrying } from "./lib/fs_retry.ts";
import { type JUnitCase, parseJUnit } from "./lib/junit.ts";
import { staticGraph } from "./lib/module_graph.ts";
import { packAndInstall, resolveFrom } from "./lib/pack.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const swamp = resolve(repo, option("--swamp") ?? "../swamp");
const requireSwamp = argv.includes("--require");
const keep = argv.includes("--keep");
const isWindows = process.platform === "win32";

const work = join(repo, ".cache", "extension-bundling");
const fixtures = join(repo, "test", "bun-only", "fixtures", "imports", "e2e");
const runBundle = join(repo, "test", "swamp-compat", "run_bundle.ts");
const polyfillPreload = join(repo, "src", "polyfill.ts");
const importsPreload = join(repo, "src", "imports.ts");
/** Swamp's spellings of zod in its external bundles (src/domain/models/bundle.ts). */
const ZOD_EXTERNAL = ["npm:zod@4", "npm:zod", "zod"];
const MODES = ["external", "self-contained"] as const;
type Mode = (typeof MODES)[number];

const problems: string[] = [];
function check(name: string, ok: boolean, detail?: string): boolean {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `\n       ${detail.split("\n").join("\n       ")}` : ""}`,
  );
  if (!ok) problems.push(detail ? `${name}: ${detail}` : name);
  return ok;
}
function section(title: string): void {
  console.log(`\n== ${title}`);
}
const slash = (p: string) => p.replace(/\\/g, "/");

/** Async on purpose: the remote fixture server in this process must keep answering. */
async function run(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined> = {},
  timeoutMs = 600_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, NO_COLOR: "1", SWAMP_NO_TELEMETRY: "1", ...env })) {
    if (v !== undefined) merged[k] = v;
  }
  const p = Bun.spawn(cmd, {
    cwd,
    env: merged,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}
const tail = (r: { stdout: string; stderr: string }, n = 3000) => `${r.stdout.slice(-n)}${r.stderr.slice(-n)}`.trim();
const lastJson = (s: string): unknown => {
  try {
    return JSON.parse(s.trim().split("\n").at(-1) ?? "");
  } catch {
    return undefined;
  }
};

function walk(dir: string, keepFile: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") out.push(...walk(p, keepFile));
    } else if (keepFile(p)) {
      out.push(p);
    }
  }
  return out.sort();
}

function readCases(xmlPath: string): JUnitCase[] | undefined {
  try {
    return parseJUnit(readFileSync(xmlPath, "utf8"), "file");
  } catch {
    return undefined;
  }
}
function summarize(cases: JUnitCase[]) {
  const by = { passed: 0, failed: 0, skipped: 0, files: new Set(cases.map((c) => c.file)).size };
  for (const c of cases) by[c.outcome]++;
  return by;
}

async function bundle(
  entry: string,
  out: string,
  mode: Mode,
  plugin: DenoImportsOptions,
): Promise<string | undefined> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    external: mode === "external" ? ZOD_EXTERNAL : [],
    throw: false,
    plugins: [createDenoImportsPlugin(plugin)],
  });
  const output = result.outputs[0];
  if (
    !check(
      `Bun.build ${relative(dirname(dirname(entry)), entry)} (${mode})`,
      result.success && !!output,
      result.logs.map(String).join("\n"),
    )
  ) {
    return undefined;
  }
  const code = await output!.text();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, code);
  return code;
}

/**
 * The directories (as they appear in Bun's `// <path>` module comments) a
 * package of `cacheDir` may be bundled from: its version-isolated alias, or,
 * at the same version, the copy under its own name, which the resolver
 * shares with the packages that depend on it (peer dependencies).
 */
function cachedPackageDirs(cacheDir: string, key: string, alias: string): string[] {
  const at = `${basename(cacheDir)}/node_modules/`;
  const dirs = [`${at}${alias}/`];
  const p = parsePackageSpecifier(key);
  const version = (dir: string) => {
    try {
      return (JSON.parse(readFileSync(join(cacheDir, "node_modules", dir, "package.json"), "utf8")) as {
        version?: string;
      }).version;
    } catch {
      return undefined;
    }
  };
  if (p && version(alias) !== undefined && version(alias) === version(installName(p))) {
    dirs.push(`${at}${installName(p)}/`);
  }
  return dirs;
}

/**
 * Checks that every package of `deps` was bundled from `cacheDir` (its alias,
 * or its shared copy), not from some other node_modules or Bun's
 * auto-install cache; zod in external mode must not be bundled at all.
 */
function checkBundledFromCache(
  label: string,
  mode: Mode,
  code: string,
  cacheDir: string,
  deps: { specifiers: string[]; aliases: Record<string, string> },
): void {
  // Bun names each bundled module in a `// <path>` comment.
  const from = slash(code);
  for (const key of deps.specifiers) {
    const alias = deps.aliases[key]!;
    const dirs = cachedPackageDirs(cacheDir, key, alias);
    const bundled = dirs.some((d) => from.includes(d));
    const externalZod = mode === "external" && /^npm:zod(@|$)/.test(key);
    check(
      `${label} (${mode}): ${key} ${externalZod ? "left external" : `bundled from ${dirs.join(" or ")}`}`,
      externalZod ? !bundled : bundled,
    );
  }
}

interface BundleRun {
  ok: boolean;
  checks: { name: string; ok: boolean; detail?: string }[];
}

let compiledHarness: Promise<string | undefined> | undefined;

/**
 * test/swamp-compat/run_bundle_standalone.ts built with `bun build --compile`
 * (once; undefined if the build failed). Building never runs deno, so it is
 * safe under the trap.
 */
function compiledBundleHarness(): Promise<string | undefined> {
  return (compiledHarness ??= (async () => {
    const exe = join(work, "bin", isWindows ? "run_bundle.exe" : "run_bundle");
    mkdirSync(dirname(exe), { recursive: true });
    try {
      removeRetrying(exe); // a previous run's binary may still be locked on Windows
    } catch (err) {
      // Reported once; a rejection here would be rethrown at every bundle run.
      check("compiled run_bundle harness builds", false, `could not remove the previous ${relative(repo, exe)}: ${err}`);
      return undefined;
    }
    const r = await run(
      [process.execPath, "build", "--compile", "test/swamp-compat/run_bundle_standalone.ts", "--outfile", exe],
      repo,
    );
    return check("compiled run_bundle harness builds", r.code === 0 && existsSync(exe), tail(r)) ? exe : undefined;
  })());
}

/**
 * Runs a bundle as run-swamp-compat.ts does: under `bun --preload
 * buno/polyfill` and inside the compiled harness, which must agree check by
 * check (Deno is the reference there; it is trapped here).
 */
async function runSwampBundle(label: string, out: string, mode: Mode): Promise<void> {
  const exe = await compiledBundleHarness();
  const runners: [string, string[]][] = [
    ["bun", [process.execPath, "--preload", "@swamp-club/buno/polyfill", "test/swamp-compat/run_bundle.ts", out, mode]],
  ];
  if (exe) runners.push(["compiled", [exe, out, mode]]);
  const signatures: string[] = [];
  for (const [runtime, cmd] of runners) {
    const r = await run(cmd, repo);
    const result = lastJson(r.stdout) as BundleRun | undefined;
    if (!result || !Array.isArray(result.checks)) {
      check(`run_bundle ${label} (${mode}) [${runtime}]`, false, `no result (exit ${r.code}):\n${tail(r)}`);
      continue;
    }
    const failed = result.checks.filter((c) => !c.ok);
    check(
      `run_bundle ${label} (${mode}) [${runtime}]: ${result.checks.length - failed.length}/${result.checks.length} checks`,
      result.ok && failed.length === 0 && r.code === 0,
      failed.map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ""}`).join("\n"),
    );
    signatures.push(result.checks.map((c) => `${c.ok ? "ok" : "FAILED"} ${c.name}`).join("; "));
  }
  if (signatures.length === runners.length && runners.length > 1) {
    check(
      `run_bundle ${label} (${mode}): compiled ran the same checks as bun`,
      signatures.every((s) => s === signatures[0]),
      signatures.join("\n"),
    );
  }
}

// 0. No deno -------------------------------------------------------------------
section("no deno");
mkdirSync(work, { recursive: true });
const trapDir = join(work, "deno-trap");
const trapLog = join(work, "deno-invocations.log");
rmSync(trapDir, { recursive: true, force: true });
rmSync(trapLog, { force: true });
mkdirSync(trapDir, { recursive: true });
if (isWindows) {
  writeFileSync(
    join(trapDir, "deno.cmd"),
    `@echo deno %* >> "${trapLog}"\r\n@echo run-extension-bundling: deno must not be invoked 1>&2\r\n@exit /b 127\r\n`,
  );
} else {
  const trap = join(trapDir, "deno");
  writeFileSync(
    trap,
    `#!/bin/sh\necho "deno $*" >> '${trapLog}'\necho 'run-extension-bundling: deno must not be invoked' >&2\nexit 127\n`,
  );
  chmodSync(trap, 0o755);
}
{
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const exe = (dir: string, name: string) =>
    (isWindows ? [`${name}.exe`, `${name}.cmd`] : [name]).some((f) => existsSync(join(dir, f)));
  const dirs = (process.env[pathKey] ?? "").split(delimiter).filter((d) => d !== "");
  const dropped = dirs.filter((d) => exe(d, "deno") && !exe(d, "bun"));
  process.env[pathKey] = [trapDir, ...dirs.filter((d) => !dropped.includes(d))].join(delimiter);
  if (pathKey !== "PATH") process.env.PATH = process.env[pathKey];
  const which = Bun.which("deno", { PATH: process.env[pathKey] });
  check(
    `"deno" on PATH is the trap${dropped.length > 0 ? ` (dropped ${dropped.join(", ")})` : ""}`,
    which !== null && slash(dirname(which)) === slash(trapDir),
    `Bun.which("deno") = ${which}`,
  );
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), "buno-ext-bundling-")));
console.log(`temporary directory: ${temp}`);

// 1. + 2. Swamp ------------------------------------------------------------------
const extensionsDir = join(swamp, "extensions");
let swampExtensionTests: { passed: number; files: number } | undefined;
if (!existsSync(extensionsDir) || !statSync(extensionsDir).isDirectory()) {
  const msg = `no Swamp checkout at ${swamp} (pass --swamp <dir>)`;
  section("Swamp extensions");
  if (requireSwamp) check("Swamp checkout", false, msg);
  else console.log(`skipping the Swamp bundles and extension tests: ${msg}`);
} else {
  await swampBundles();
  await swampTests();
}

async function swampBundles(): Promise<void> {
  section(`Swamp bundles (${extensionsDir})`);
  // Entry points: non-test modules not under (or named with) a leading `_`.
  const entries = walk(extensionsDir, (p) => {
    const rel = relative(extensionsDir, p);
    return p.endsWith(".ts") && !p.endsWith("_test.ts") && !rel.split(/[\\/]/).some((part) => part.startsWith("_"));
  });
  if (!check(`extension entry points: ${entries.length}`, entries.length > 0, `none under ${extensionsDir}`)) return;
  const cacheDir = join(work, "swamp-cache");
  const bundleDir = join(work, "bundles");
  rmSync(bundleDir, { recursive: true, force: true });
  for (const entry of entries) {
    const name = relative(extensionsDir, entry).replace(/[\\/]/g, "__").replace(/\.ts$/, "");
    let deps;
    try {
      deps = await prepareExtensionDeps(entry, { cacheDir });
    } catch (e) {
      check(`prepareExtensionDeps ${name}`, false, String((e as Error)?.stack ?? e));
      continue;
    }
    check(
      `prepareExtensionDeps ${name}: ${deps.specifiers.join(", ")} (${deps.installed ? "installed" : "cache hit"})`,
      deps.specifiers.length > 0 && deps.remote.length === 0,
      `remote: ${deps.remote.join(", ")}`,
    );
    // A second call is the cache-hit fast path.
    const again = await prepareExtensionDeps(entry, { cacheDir });
    check(`prepareExtensionDeps ${name}: second call is a cache hit`, !again.installed);
    for (const mode of MODES) {
      const out = join(bundleDir, `${name}.${mode}.js`);
      const code = await bundle(entry, out, mode, { cacheDir, aliases: deps.aliases });
      if (code === undefined) continue;
      checkBundledFromCache(name, mode, code, cacheDir, deps);
      if (mode === "external") {
        check(
          `${name} (external): zod is imported in a form run_bundle.ts rewrites`,
          /import\s*(?:\{[^}]+\}|\*\s*as\s+\w+)\s*from\s*["'](?:npm:)?zod(?:@[^"']*)?["']/.test(code),
        );
      }
      await runSwampBundle(name, out, mode);
    }
  }
}

async function swampTests(): Promise<void> {
  section("Swamp extension tests (bun test --preload polyfill --preload imports)");
  // Baseline: run-swamp-compat.ts step 3 (copy inside the repo, polyfill only,
  // packages from buno's devDependencies).
  const nativeCopy = join(work, "extensions-native");
  rmSync(nativeCopy, { recursive: true, force: true });
  cpSync(extensionsDir, nativeCopy, { recursive: true });
  const nativeTests = walk(nativeCopy, (p) => p.endsWith("_test.ts")).map((p) => `./${slash(relative(repo, p))}`);
  const nativeXml = join(work, "extensions-native.xml");
  rmSync(nativeXml, { force: true });
  const n = await run([
    process.execPath,
    "test",
    "--isolate",
    "--preload",
    "./src/polyfill.ts",
    "--reporter=junit",
    `--reporter-outfile=${nativeXml}`,
    ...nativeTests,
  ], repo);
  const nativeCases = readCases(nativeXml);
  const baseline = nativeCases ? summarize(nativeCases) : undefined;
  check(
    `baseline (run-swamp-compat step 3): ${
      baseline ? `${baseline.files} files, ${baseline.passed} passed, ${baseline.failed} failed` : "no report"
    }`,
    !!baseline && baseline.failed === 0 && baseline.files === nativeTests.length,
    `exit ${n.code}:\n${tail(n)}`,
  );

  // The copy outside the repo, with Swamp's import map and buno-installed packages.
  const root = join(temp, "swamp-ext");
  cpSync(extensionsDir, join(root, "extensions"), { recursive: true });
  const swampConfig = parseJsonc(readFileSync(join(swamp, "deno.json"), "utf8")) as Record<string, unknown>;
  const config: Record<string, unknown> = { imports: swampConfig.imports };
  if (swampConfig.scopes) config.scopes = swampConfig.scopes;
  writeFileSync(join(root, "deno.json"), JSON.stringify(config, null, 2));
  const tests = walk(join(root, "extensions"), (p) => p.endsWith("_test.ts"));
  const cacheDir = join(root, ".buno-cache");
  let deps;
  try {
    deps = await prepareExtensionDeps(tests, { cacheDir });
  } catch (e) {
    check("prepareExtensionDeps (extension tests)", false, String((e as Error)?.stack ?? e));
    return;
  }
  console.log(`     packages: ${deps.specifiers.join(", ")}`);
  const env = { BUNO_IMPORTS_CACHE_DIR: cacheDir };
  const rel = tests.map((t) => `./${slash(relative(root, t))}`);
  const xml = join(temp, "swamp-ext.xml");
  const b = await run(
    [
      process.execPath,
      "test",
      "--no-install",
      "--isolate",
      "--preload",
      polyfillPreload,
      "--preload",
      importsPreload,
      "--reporter=junit",
      `--reporter-outfile=${xml}`,
      ...rel,
    ],
    root,
    env,
  );
  const cases = readCases(xml);
  if (!cases) {
    check("extension tests: report", false, `no report (exit ${b.code}):\n${tail(b)}`);
    return;
  }
  const s = summarize(cases);
  swampExtensionTests = { passed: s.passed, files: s.files };
  check(`extension tests: ${tests.length} files, ${s.files} reported`, s.files === tests.length);
  check(
    `extension tests: ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped`,
    s.failed === 0 && s.passed > 0 && b.code === 0,
    cases.filter((c) => c.outcome === "failed").map((c) => `${c.file} :: ${c.name}: ${c.message ?? ""}`).join("\n"),
  );
  if (baseline) {
    check(
      `extension tests: pass count equals the run-swamp-compat step 3 baseline (${baseline.passed})`,
      s.passed === baseline.passed,
      `${s.passed} vs ${baseline.passed}`,
    );
  }
  // Control: without buno/imports the copy cannot resolve its imports.
  const control = await run(
    [process.execPath, "test", "--no-install", "--isolate", "--preload", polyfillPreload, rel[0]!],
    root,
  );
  check(
    "control: the same copy fails without --preload buno/imports",
    control.code !== 0 && /Cannot find (?:package|module)/.test(control.stdout + control.stderr),
    tail(control),
  );
}

// 3. Synthetic extensions -----------------------------------------------------------
await syntheticFixtures();

async function syntheticFixtures(): Promise<void> {
  section("synthetic extensions");
  const e2e = join(temp, "e2e");
  cpSync(fixtures, e2e, { recursive: true });
  // Nothing above the copies may help resolution.
  const above: string[] = [];
  for (let d = temp;; d = dirname(d)) {
    for (const f of ["package.json", "node_modules", "deno.json", "deno.jsonc"]) {
      if (existsSync(join(d, f))) above.push(join(d, f));
    }
    if (dirname(d) === d) break;
  }
  check("no package.json, node_modules or deno.json above the fixtures", above.length === 0, above.join(", "));
  check("no deno.json discovered for the fixtures", findDenoConfig(join(e2e, "inline")) === undefined);
  const cacheDir = join(temp, "fixtures-cache");
  const runModel = join(e2e, "run_model.ts");

  // (1) Inline npm: + jsr: imports, no deno.json / package.json.
  {
    const entry = join(e2e, "inline", "extension.ts");
    const deps = await prepareExtensionDeps(entry, { cacheDir });
    check(
      `inline: packages ${deps.specifiers.join(", ")}`,
      JSON.stringify(deps.specifiers) === JSON.stringify(["jsr:@std/path@^1.1.4", "jsr:@std/text@1", "npm:zod@4"]),
    );
    for (const mode of MODES) {
      const out = join(temp, "bundles", `inline.${mode}.js`);
      // Only cacheDir: the plugin reads buno-aliases.json itself.
      const code = await bundle(entry, out, mode, { cacheDir });
      if (code === undefined) continue;
      checkBundledFromCache("inline", mode, code, cacheDir, deps);
      await runSwampBundle("inline", out, mode);
    }
    const expected = { type: "@test/inline-deps", result: { title: "MyExtension", file: "notes.txt" } };
    const argsJson = JSON.stringify({ file: "notes.txt" });
    const globalJson = JSON.stringify({ name: "my extension" });
    const bundled = await run([
      process.execPath,
      runModel,
      join(temp, "bundles", "inline.self-contained.js"),
      "describe",
      argsJson,
      globalJson,
    ], e2e);
    check(
      "inline: self-contained bundle runs",
      JSON.stringify(lastJson(bundled.stdout)) === JSON.stringify(expected),
      tail(bundled),
    );
    const env = { BUNO_IMPORTS_CACHE_DIR: cacheDir };
    const source = await run(
      [
        process.execPath,
        "--no-install",
        "--preload",
        importsPreload,
        "--preload",
        polyfillPreload,
        runModel,
        entry,
        "describe",
        argsJson,
        globalJson,
      ],
      join(e2e, "inline"),
      env,
    );
    check(
      "inline: source runs under --preload buno/imports",
      JSON.stringify(lastJson(source.stdout)) === JSON.stringify(expected),
      tail(source),
    );
    const control = await run(
      [process.execPath, "--no-install", runModel, entry, "describe", argsJson, globalJson],
      join(e2e, "inline"),
    );
    check("inline: control fails without buno/imports", control.code !== 0, tail(control));
  }

  // (2) Conflicting versions, one shared cache, one process.
  {
    const dir = join(e2e, "conflict");
    const a = await prepareExtensionDeps(join(dir, "ext_a.ts"), { cacheDir });
    const b = await prepareExtensionDeps(join(dir, "ext_b.ts"), { cacheDir });
    const wanted: Record<string, [string, string]> = {
      "npm:lodash@4.17.20": ["__buno_npm_lodash_4_17_20", "4.17.20"],
      "npm:lodash@4.17.21": ["__buno_npm_lodash_4_17_21", "4.17.21"],
      "jsr:@std/semver@1.0.0": ["__buno_jsr_std__semver_1_0_0", "1.0.0"],
      "jsr:@std/semver@1.0.5": ["__buno_jsr_std__semver_1_0_5", "1.0.5"],
    };
    for (const [key, [alias, version]] of Object.entries(wanted)) {
      let installed: string | undefined;
      try {
        installed = (JSON.parse(readFileSync(join(cacheDir, "node_modules", alias, "package.json"), "utf8")) as {
          version?: string;
        }).version;
      } catch {
        installed = undefined;
      }
      check(
        `conflict: ${key} → ${alias} (${installed ?? "missing"})`,
        b.aliases[key] === alias && installed === version,
        `alias ${b.aliases[key]}, installed ${installed}`,
      );
    }
    check(
      "conflict: the second extension keeps the first one's aliases",
      Object.keys(a.aliases).every((k) => b.aliases[k] === a.aliases[k]),
    );
    const expected = { a: { lodash: "4.17.20", semver: "1.2.3" }, b: { lodash: "4.17.21", semver: "4.5.6" } };
    const outA = join(temp, "bundles", "ext_a.js");
    const outB = join(temp, "bundles", "ext_b.js");
    if (
      (await bundle(join(dir, "ext_a.ts"), outA, "self-contained", { cacheDir })) &&
      (await bundle(join(dir, "ext_b.ts"), outB, "self-contained", { cacheDir }))
    ) {
      const r = await run([process.execPath, join(dir, "load_both.ts"), outA, outB], dir);
      check(
        "conflict: both bundles load in one process",
        JSON.stringify(lastJson(r.stdout)) === JSON.stringify(expected),
        tail(r),
      );
    }
    const r = await run(
      [process.execPath, "--no-install", "--preload", importsPreload, join(dir, "load_both.ts")],
      dir,
      { BUNO_IMPORTS_CACHE_DIR: cacheDir },
    );
    check(
      "conflict: both sources load in one process under --preload buno/imports",
      JSON.stringify(lastJson(r.stdout)) === JSON.stringify(expected),
      tail(r),
    );
  }

  // (3) Remote TypeScript module from a local server.
  {
    const dir = join(e2e, "remote");
    const served = join(dir, "server");
    const hits = new Map<string, number>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        hits.set(path, (hits.get(path) ?? 0) + 1);
        if (path === "/redirect/greet.ts") return Response.redirect(new URL("/v1/greet.ts", req.url).href, 302);
        const file = join(served, ...path.split("/").filter((p) => p !== "" && p !== ".."));
        if (!existsSync(file) || !statSync(file).isFile()) return new Response("not found", { status: 404 });
        return new Response(readFileSync(file), {
          headers: { "content-type": "application/typescript; charset=utf-8" },
        });
      },
    });
    const total = () => [...hits.values()].reduce((x, y) => x + y, 0);
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const entry = join(dir, "extension.ts");
      writeFileSync(entry, readFileSync(entry, "utf8").replaceAll("__REMOTE_ORIGIN__", origin));
      const remoteCacheDir = join(temp, "remote-cache");
      const deps = await prepareExtensionDeps(entry, { cacheDir });
      check(
        `remote: packages ${deps.specifiers.join(", ")}, remote ${deps.remote.join(", ")}`,
        JSON.stringify(deps.specifiers) === JSON.stringify(["npm:zod@4"]) &&
          JSON.stringify(deps.remote) === JSON.stringify([`${origin}/redirect/greet.ts`]),
      );
      check("remote: nothing fetched while preparing", total() === 0);
      const first = join(temp, "bundles", "remote.self-contained.js");
      const firstCode = await bundle(entry, first, "self-contained", { cacheDir, remoteCacheDir });
      if (firstCode !== undefined) {
        checkBundledFromCache("remote", "self-contained", firstCode, cacheDir, deps);
        check(
          "remote: first build fetched the redirect, its target and the relative import (not the decoy)",
          hits.get("/redirect/greet.ts") === 1 && hits.get("/v1/greet.ts") === 1 && hits.get("/v1/util.ts") === 1 &&
            !hits.has("/redirect/util.ts"),
          JSON.stringify(Object.fromEntries(hits)),
        );
        await runSwampBundle("remote", first, "self-contained");
        const r = await run([process.execPath, runModel, first, "hello", JSON.stringify({ who: "deno" })], dir);
        check(
          "remote: the bundle greets through the remote module",
          JSON.stringify(lastJson(r.stdout)) ===
            JSON.stringify({
              type: "@test/remote-import",
              result: { text: "hello, deno! (v1)" },
              greeting: "hello, bun! (v1)",
            }),
          tail(r),
        );
      }
      const before = total();
      const second = join(temp, "bundles", "remote.external.js");
      if (await bundle(entry, second, "external", { cacheDir, remoteCacheDir })) {
        check(
          "remote: second build is a cache hit (no requests)",
          total() === before,
          `${total() - before} new request(s)`,
        );
        await runSwampBundle("remote", second, "external");
      }
      await server.stop(true);
      const offline = join(temp, "bundles", "remote.offline.js");
      if (await bundle(entry, offline, "self-contained", { cacheDir, remoteCacheDir, allowRemote: "cache-only" })) {
        check("remote: cache-only build with the server stopped", total() === before);
      }
      const r = await run(
        [
          process.execPath,
          "--no-install",
          "--preload",
          importsPreload,
          runModel,
          entry,
          "hello",
          JSON.stringify({ who: "runtime" }),
        ],
        dir,
        { BUNO_IMPORTS_CACHE_DIR: cacheDir, BUNO_REMOTE_CACHE_DIR: remoteCacheDir, BUNO_ALLOW_REMOTE: "cache-only" },
      );
      check(
        "remote: source runs offline under --preload buno/imports (BUNO_ALLOW_REMOTE=cache-only)",
        (lastJson(r.stdout) as { greeting?: string } | undefined)?.greeting === "hello, bun! (v1)",
        tail(r),
      );
    } finally {
      await server.stop(true);
    }
  }
}

// 4. Startup ------------------------------------------------------------------------
await startup();

async function startup(): Promise<void> {
  section("startup: buno/polyfill without buno/imports");
  // The full startup checks (builtins, require.cache, bundle, timing budget)
  // are scripts/bench-startup.ts; this keeps the buno/imports split.
  const importsDir = join(repo, "src", "imports");
  const outside = [join(repo, "src", "imports.ts"), join(repo, "src", "cli.ts")];
  for (const start of ["src/polyfill.ts", "src/index.ts"]) {
    // Lazily required modules count too: they must not reach src/imports either.
    const { modules } = staticGraph(join(repo, start), { followDeferred: true });
    const bad = modules.filter((f) => f.startsWith(importsDir + (isWindows ? "\\" : "/")) || outside.includes(f));
    check(
      `${start}: ${modules.length} modules reachable, none under src/imports`,
      bad.length === 0,
      bad.join(", "),
    );
  }
  const variants: [string, string[]][] = [
    ["bun -e 0", ["-e", "0"]],
    ["--preload polyfill", ["--preload", "./src/polyfill.ts", "-e", "0"]],
    ["--preload imports --preload polyfill", [
      "--preload",
      "./src/imports.ts",
      "--preload",
      "./src/polyfill.ts",
      "-e",
      "0",
    ]],
  ];
  const runs = 15;
  const times = new Map<string, number[]>(variants.map(([n]) => [n, []]));
  for (let i = 0; i < runs + 1; i++) {
    for (const [name, args] of variants) {
      const t0 = performance.now();
      const r = await run([process.execPath, ...args], repo);
      const ms = performance.now() - t0;
      if (r.code !== 0) {
        check(`startup: ${name}`, false, tail(r));
        return;
      }
      if (i > 0) times.get(name)!.push(ms); // the first round warms the transpiler cache
    }
  }
  const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
  for (const [name, xs] of times) {
    console.log(`     ${name.padEnd(40)} median ${median(xs).toFixed(1)} ms (${runs} runs)`);
  }
}

// 5. External consumer --------------------------------------------------------------
await consumer();

async function consumer(): Promise<void> {
  section("external consumer (bun pm pack tarball)");
  const project = join(temp, "consumer");
  // Pack, install and the zero-dependency check: scripts/lib/pack.ts (shared
  // with bun run test:package, which checks the package itself in depth).
  const tarball = await packAndInstall({
    repo,
    project,
    check,
    run,
    files: {
      "deno.json": JSON.stringify({ imports: { zod: "npm:zod@^4.1.0", "@std/path": "jsr:@std/path@^1.1.4" } }, null, 2),
    },
  });
  if (!tarball) return;
  const resolved = (spec: string) => resolveFrom(project, spec);
  check(
    `@swamp-club/buno/imports → ${resolved("@swamp-club/buno/imports")}`,
    resolved("@swamp-club/buno/imports") === "node_modules/@swamp-club/buno/src/imports.ts",
  );
  check(
    `@swamp-club/buno/imports/api → ${resolved("@swamp-club/buno/imports/api")}`,
    resolved("@swamp-club/buno/imports/api") === "node_modules/@swamp-club/buno/src/imports/mod.ts",
  );
  check(
    `@swamp-club/buno/polyfill → ${resolved("@swamp-club/buno/polyfill")}`,
    resolved("@swamp-club/buno/polyfill") === "node_modules/@swamp-club/buno/src/polyfill.ts",
  );

  cpSync(join(fixtures, "inline", "extension.ts"), join(project, "ext", "extension.ts"));
  writeFileSync(
    join(project, "build.ts"),
    [
      `import { createDenoImportsPlugin, prefetchRemote, prepareExtensionDeps, syncProject } from "@swamp-club/buno/imports/api";`,
      `const deps = await prepareExtensionDeps(["./ext/extension.ts"], { cacheDir: ".buno-cache" });`,
      `const result = await Bun.build({`,
      `  entrypoints: ["./ext/extension.ts"],`,
      `  target: "bun",`,
      `  format: "esm",`,
      `  plugins: [createDenoImportsPlugin({ cacheDir: deps.cacheDir, aliases: deps.aliases })],`,
      `});`,
      `await Bun.write("./out/extension.js", result.outputs[0]!);`,
      `const { model } = await import("./out/extension.js");`,
      `const out = await model.methods.describe.execute({ file: "a/b.txt" }, { globalArgs: { name: "consumer ext" } });`,
      `console.log(JSON.stringify({ specifiers: deps.specifiers, out, api: [typeof syncProject, typeof prefetchRemote] }));`,
    ].join("\n"),
  );
  const built = await run([process.execPath, "--no-install", "build.ts"], project);
  check(
    "consumer: prepareExtensionDeps() + Bun.build() through @swamp-club/buno/imports/api",
    JSON.stringify(lastJson(built.stdout)) ===
      JSON.stringify({
        specifiers: ["jsr:@std/path@^1.1.4", "jsr:@std/text@1", "npm:zod@4"],
        out: { title: "ConsumerExt", file: "b.txt" },
        api: ["function", "function"],
      }),
    tail(built),
  );
  // Importing the API registers nothing: an npm: import still fails afterwards,
  // although BUNO_IMPORTS_CACHE_DIR would let a registered plugin resolve it
  // (the control, importing @swamp-club/buno/imports instead, shows that it does).
  const probe = (module: string) =>
    `import ${
      JSON.stringify(module)
    };\ntry {\n  await import("./ext/extension.ts");\n  console.log("registered");\n} ` +
    `catch {\n  console.log("not registered");\n}\n`;
  writeFileSync(join(project, "api_only.ts"), probe("@swamp-club/buno/imports/api"));
  writeFileSync(join(project, "api_control.ts"), probe("@swamp-club/buno/imports"));
  const cacheEnv = { BUNO_IMPORTS_CACHE_DIR: join(project, ".buno-cache") };
  const apiOnly = await run([process.execPath, "--no-install", "api_only.ts"], project, cacheEnv);
  const apiControl = await run([process.execPath, "--no-install", "api_control.ts"], project, cacheEnv);
  check(
    "consumer: importing @swamp-club/buno/imports/api registers no runtime plugin (importing @swamp-club/buno/imports does)",
    apiOnly.stdout.trim() === "not registered" && apiControl.stdout.trim() === "registered",
    `api: ${tail(apiOnly)}\ncontrol: ${tail(apiControl)}`,
  );
  writeFileSync(
    join(project, "main.ts"),
    `import { model } from "./ext/extension.ts";\nconsole.log(JSON.stringify({ type: model.type, deno: typeof Deno.version.deno }));\n`,
  );
  const preloaded = await run(
    [
      process.execPath,
      "--no-install",
      "--preload",
      "@swamp-club/buno/imports",
      "--preload",
      "@swamp-club/buno/polyfill",
      "main.ts",
    ],
    project,
    { BUNO_IMPORTS_CACHE_DIR: join(project, ".buno-cache") },
  );
  check(
    "consumer: bun --preload @swamp-club/buno/imports --preload @swamp-club/buno/polyfill",
    JSON.stringify(lastJson(preloaded.stdout)) === JSON.stringify({ type: "@test/inline-deps", deno: "string" }),
    tail(preloaded),
  );

  // buno sync through the bin.
  const bin = join(project, "node_modules", ".bin", isWindows ? "buno.exe" : "buno");
  check(`bin: ${slash(relative(project, bin))}`, existsSync(bin) || existsSync(bin.replace(/\.exe$/, ".cmd")));
  const buno = (...args: string[]) => run([process.execPath, "run", "buno", ...args], project);
  const before = await buno("sync", "--check");
  check("buno sync --check: out of date before syncing (exit 1)", before.code === 1, tail(before));
  const synced = await buno("sync");
  check("buno sync", synced.code === 0, tail(synced));
  const pkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  check(
    `buno sync: package.json dependencies ${JSON.stringify(pkg.dependencies)}`,
    pkg.dependencies?.zod === "^4.1.0" && pkg.dependencies["@std/path"] === "npm:@jsr/std__path@^1.1.4" &&
      pkg.dependencies["@swamp-club/buno"] === `file:./${tarball}`,
  );
  check(
    "buno sync: bunfig.toml has the @jsr scope",
    readFileSync(join(project, "bunfig.toml"), "utf8").includes("npm.jsr.io"),
  );
  const after = await buno("sync", "--check");
  check("buno sync --check: up to date (exit 0)", after.code === 0 && after.stdout.includes("up to date"), tail(after));
  writeFileSync(
    join(project, "deno.json"),
    JSON.stringify(
      { imports: { zod: "npm:zod@^4.1.0", "@std/path": "jsr:@std/path@^1.1.4", "@std/text": "jsr:@std/text@^1" } },
      null,
      2,
    ),
  );
  const drift = await buno("sync", "--check");
  check(
    "buno sync --check: a new deno.json import is drift (exit 1)",
    drift.code === 1 && drift.stderr.includes("package.json"),
    tail(drift),
  );
}

// Summary ---------------------------------------------------------------------------
section("summary");
check("deno was never invoked", !existsSync(trapLog), existsSync(trapLog) ? readFileSync(trapLog, "utf8") : undefined);
if (swampExtensionTests) {
  console.log(`Swamp extension tests: ${swampExtensionTests.files} files, ${swampExtensionTests.passed} passed`);
}
if (keep) console.log(`kept ${temp}`);
else removeBestEffort(temp);
if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p.split("\n")[0]}`);
  console.log("extension-bundling: FAILED");
  process.exit(1);
}
console.log("extension-bundling: OK");
