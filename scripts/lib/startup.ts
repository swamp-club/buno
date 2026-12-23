/**
 * Deterministic startup checks for `buno/polyfill` and `buno`, shared by
 * scripts/bench-startup.ts and test/bun-only/startup.test.ts.
 *
 * - static: the import graph of src/polyfill.ts and src/index.ts
 *   (scripts/lib/module_graph.ts) imports only the builtins in
 *   `EAGER_BUILTINS`, none of `HEAVY_BUILTINS`, no module in `LAZY_MODULES`,
 *   and stays within the module-count budget of scripts/startup-budget.json.
 * - runtime: `bun --preload ./src/polyfill.ts -e …` lists `require.cache`
 *   after a 50 ms timer. No lazy module and no `bun:` builtin may be there,
 *   and every buno module there must be in the static graph (one that is not
 *   was loaded by a `require()` at startup). A positive control touches
 *   `Deno.Command`, `Deno.serve`, `Deno.listen` and `Deno.UnsafePointer`
 *   and must see their modules and `bun:ffi`, so an empty list cannot pass
 *   by accident.
 * - bundle: `Bun.build({ target: "bun" })` of both entries imports at its
 *   top level only the builtins in `EAGER_BUILTINS`. A bundle hoists the
 *   static builtin imports of lazily required modules (src/net/tcp.ts,
 *   src/net/tls.ts, src/http/serve.ts require theirs for that reason), and
 *   `--compile` output is such a bundle.
 *
 * Measured on Bun 1.4.5 (Linux x64, macOS arm64, Windows 11): `require.cache`
 * lists buno's modules and the `bun:` builtins that were `require()`d, but no
 * `node:` builtin, however it was loaded; Bun has no API listing loaded
 * builtins (`process.moduleLoadList` is empty). Builtins are therefore
 * checked statically, and `require()`d `node:` builtins are not checked at
 * runtime. On Windows the cache keys are backslashed absolute paths; they
 * are compared relative to the repository with forward slashes.
 */

import { isAbsolute, join, relative, resolve } from "node:path";
import { bundleImports, staticGraph } from "./module_graph.ts";

export const repo = resolve(import.meta.dir, "../..");
export const ENTRIES = ["src/polyfill.ts", "src/index.ts"] as const;

/**
 * Builtins the startup graph may import. A new one fails the static check
 * and must be added here on purpose. node:tty (about 6 ms, and most of
 * node:net with it) and node:crypto (about 5 ms) used to be here; they are
 * now required on first use.
 */
export const EAGER_BUILTINS: ReadonlySet<string> = new Set([
  "node:fs",
  "node:module",
  "node:os",
  "node:path",
  "node:url",
  "node:util",
]);

/** Builtins that must never load at startup (first-load cost measured on Linux x64: http 9.7 ms, tls 6.5 ms, net 5.9 ms). */
export const HEAVY_BUILTINS: ReadonlySet<string> = new Set([
  "bun:ffi",
  "bun:sqlite",
  "bun:test",
  "node:async_hooks",
  "node:child_process",
  "node:crypto",
  "node:dns",
  "node:http",
  "node:http2",
  "node:https",
  "node:net",
  "node:sqlite",
  "node:tls",
  "node:tty",
  "node:worker_threads",
  "node:zlib",
]);

/** buno modules loaded on first use only (a trailing `/` covers a directory). */
export const LAZY_MODULES: readonly string[] = [
  "src/bench.ts",
  "src/cli.ts",
  "src/command.ts",
  "src/http/compression.ts",
  "src/http/direct_tcp.ts",
  "src/http/methods.ts",
  "src/http/mod.ts",
  "src/http/network_errors.ts",
  "src/http/serve.ts",
  "src/http/websocket.ts",
  "src/imports.ts",
  "src/imports/",
  "src/net/",
  "src/pipe.ts",
];

/** What the positive control must see after touching the lazy namespace members. */
export const CONTROL_EXPECTED: readonly string[] = [
  "bun:ffi",
  "src/command.ts",
  "src/http/serve.ts",
  "src/net/tcp.ts",
  "src/net/tls.ts",
];

export interface Budget {
  /** Maximum number of modules in each entry's static graph. */
  modules: Record<string, number>;
  platforms: Record<string, PlatformBudget>;
}

export interface PlatformBudget {
  bun: string;
  /** Recorded p25 of the paired (polyfill − baseline) delta, ms. */
  recordedOverheadMs: number;
  recordedMedianOverheadMs: number;
  recordedBaselineMs: number;
  recordedPolyfillMs: number;
  /** ceil(max(3 × recorded, recorded + 20)): headroom for slower CI runners. */
  maxOverheadMs: number;
  recordedAt: string;
  machine: string;
}

export const budgetPath = join(repo, "scripts", "startup-budget.json");

export async function readBudget(): Promise<Budget> {
  return (await Bun.file(budgetPath).json()) as Budget;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const isLazy = (rel: string) => LAZY_MODULES.some((m) => (m.endsWith("/") ? rel.startsWith(m) : rel === m));
const rel = (p: string) => relative(repo, p).replace(/\\/g, "/");

export interface StaticResult {
  entry: string;
  modules: string[];
  builtins: string[];
  deferredBuiltins: string[];
}

export function staticChecks(budget: Budget): { checks: Check[]; results: StaticResult[] } {
  const checks: Check[] = [];
  const results: StaticResult[] = [];
  for (const entry of ENTRIES) {
    const graph = staticGraph(join(repo, entry));
    const modules = graph.modules.map(rel);
    const builtins = [...graph.builtins.keys()].sort();
    const deferredBuiltins = [
      ...new Set(graph.deferred.map((d) => d.specifier).filter((s) => s.startsWith("node:") || s.startsWith("bun:"))),
    ].sort();
    results.push({ entry, modules, builtins, deferredBuiltins });
    const importers = (b: string) => `${b} (from ${graph.builtins.get(b)!.map(rel).join(", ")})`;
    const heavy = builtins.filter((b) => HEAVY_BUILTINS.has(b));
    checks.push({
      name: `${entry}: no heavy builtin in the static graph`,
      ok: heavy.length === 0,
      detail: heavy.map(importers).join("; "),
    });
    const extra = builtins.filter((b) => !EAGER_BUILTINS.has(b) && !HEAVY_BUILTINS.has(b));
    checks.push({
      name: `${entry}: static builtins within the allowlist (${builtins.join(", ")})`,
      ok: extra.length === 0,
      detail: `not in EAGER_BUILTINS (scripts/lib/startup.ts): ${extra.map(importers).join("; ")}; ` +
        "require() it on first use, or add it to the allowlist on purpose",
    });
    const lazy = modules.filter(isLazy);
    checks.push({
      name: `${entry}: no lazily loaded module in the static graph`,
      ok: lazy.length === 0,
      detail: lazy.join(", "),
    });
    const max = budget.modules[entry];
    checks.push({
      name: `${entry}: ${modules.length} modules in the static graph (budget ${max ?? "none"})`,
      ok: max !== undefined && modules.length <= max,
      detail: max === undefined
        ? `no "modules" entry for ${entry} in scripts/startup-budget.json`
        : `raise "modules" in scripts/startup-budget.json only on purpose`,
    });
  }
  return { checks, results };
}

const STARTUP_PROBE = "setTimeout(() => process.stdout.write(JSON.stringify(Object.keys(require.cache))), 50)";
// Each member is touched the way an application would; listen() binds an
// ephemeral loopback port and closes it.
const CONTROL_PROBE = [
  "Deno.Command;",
  "Deno.serve;",
  "Deno.listen({ hostname: '127.0.0.1', port: 0 }).close();",
  "Deno.UnsafePointer.of(new Uint8Array(8));",
  STARTUP_PROBE,
].join(" ");

/** `require.cache` keys after preloading src/polyfill.ts, relative to the repo with forward slashes. */
export function probeRequireCache(control: boolean): string[] {
  const p = Bun.spawnSync([process.execPath, "--preload", "./src/polyfill.ts", "-e", control ? CONTROL_PROBE : STARTUP_PROBE], {
    cwd: repo,
    env: { ...process.env, NO_COLOR: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = p.stdout.toString();
  if (p.exitCode !== 0) {
    throw new Error(`probe exited ${p.exitCode}: ${stdout}${p.stderr.toString()}`.trim());
  }
  const keys = JSON.parse(stdout) as string[];
  return keys.map((k) => (isAbsolute(k) ? rel(k) : k)).sort();
}

export function runtimeChecks(staticModules: readonly string[]): { checks: Check[]; loaded: string[]; control: string[] } {
  const checks: Check[] = [];
  const loaded = probeRequireCache(false);
  const control = probeRequireCache(true);
  const src = loaded.filter((k) => k.startsWith("src/"));
  const lazy = src.filter(isLazy);
  checks.push({
    name: `runtime: no lazily loaded module in require.cache (${src.length} buno modules)`,
    ok: lazy.length === 0,
    detail: lazy.join(", "),
  });
  const bunKeys = loaded.filter((k) => k.startsWith("bun:") || k.startsWith("node:"));
  checks.push({ name: "runtime: no builtin in require.cache", ok: bunKeys.length === 0, detail: bunKeys.join(", ") });
  const outside = src.filter((k) => !staticModules.includes(k));
  checks.push({
    name: "runtime: every loaded buno module is in the static graph",
    ok: outside.length === 0,
    detail: `loaded by a require() at startup: ${outside.join(", ")}`,
  });
  const missing = CONTROL_EXPECTED.filter((k) => !control.includes(k));
  checks.push({
    name: `runtime: positive control sees ${CONTROL_EXPECTED.join(", ")}`,
    ok: missing.length === 0,
    detail: `missing: ${missing.join(", ")} (the probe cannot see lazy loads)`,
  });
  return { checks, loaded, control };
}

export async function bundleChecks(): Promise<{ checks: Check[]; imports: Record<string, string[]> }> {
  const checks: Check[] = [];
  const imports: Record<string, string[]> = {};
  for (const entry of ENTRIES) {
    let code: string;
    try {
      const out = await Bun.build({ entrypoints: [join(repo, entry)], target: "bun", format: "esm" });
      if (!out.success) throw new AggregateError(out.logs, "Bun.build failed");
      code = await out.outputs[0]!.text();
    } catch (err) {
      checks.push({ name: `bundle ${entry}: Bun.build`, ok: false, detail: String(err) });
      continue;
    }
    const found = bundleImports(code);
    imports[entry] = found;
    const bad = found.filter((b) => !EAGER_BUILTINS.has(b));
    checks.push({
      name: `bundle ${entry}: top-level imports within the allowlist (${found.join(", ")})`,
      ok: bad.length === 0,
      detail: `hoisted to the top of the bundle: ${bad.join(", ")}; a lazily required module must require() ` +
        "its builtins (see src/net/tcp.ts)",
    });
  }
  return { checks, imports };
}
