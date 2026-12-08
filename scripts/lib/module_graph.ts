/**
 * Static module graph of a TypeScript entry point, from
 * `Bun.Transpiler.scanImports()`: which local modules and which builtins load
 * when the entry loads (import and export statements), and which are left
 * for later (`require()` calls and dynamic `import()`, followed no further).
 *
 * Measured on Bun 1.4.5: `scanImports()` drops type-only imports
 * (`import type`, `import { type X }` with no value binding) but keeps an
 * import whose bindings are never used, which Bun's runtime elides; the
 * graph therefore over-approximates, never under-approximates, the static
 * part of startup. A `require()` at a module's top level runs when the module
 * loads, yet is listed under `deferred` here: the runtime `require.cache`
 * check in scripts/lib/startup.ts covers those.
 *
 * `bundleImports()` reads a `Bun.build()` output the same way. A bundle keeps
 * a lazily required module's body inside an `__esm()` initializer, and its
 * `require()`s as `__require()`, but hoists its static builtin imports to the
 * top level, where they load with the bundle.
 *
 * Used by scripts/bench-startup.ts, test/bun-only/startup.test.ts and the
 * startup section of scripts/run-extension-bundling.ts.
 */

import { builtinModules } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface ImportEdge {
  /** Absolute path of the importing module. */
  from: string;
  /** The specifier as written. */
  specifier: string;
  kind: Bun.ImportKind;
}

export interface ModuleGraph {
  /** Absolute path of the entry point. */
  entry: string;
  /** Local script modules reached through import/export statements (absolute paths, entry first). */
  modules: string[];
  /** Builtins imported by an import/export statement of one of `modules` (normalised, see `normalizeBuiltin`), with their importers. */
  builtins: Map<string, string[]>;
  /** `require()` calls and dynamic `import()`s in `modules`: loaded only when that code runs. */
  deferred: ImportEdge[];
  /** Other import/export statements (packages, URLs, non-script files). */
  external: ImportEdge[];
}

const SCRIPT = /\.[mc]?[jt]sx?$/;
const nodeBuiltins = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));

/** `node:x` for a Node builtin (with or without the prefix), `bun`/`bun:x` for Bun's; otherwise undefined. */
export function normalizeBuiltin(specifier: string): string | undefined {
  if (specifier === "bun" || specifier.startsWith("bun:")) return specifier;
  const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
  if (specifier.startsWith("node:") || nodeBuiltins.has(bare)) return `node:${bare}`;
  return undefined;
}

const isStatic = (kind: Bun.ImportKind) => kind === "import-statement";

export interface GraphOptions {
  /**
   * Also follow relative `require()` and `import()` of local scripts, so
   * `modules` is everything the entry can ever load, not what loads with it
   * (the edges are still listed under `deferred`).
   */
  followDeferred?: boolean;
}

/** The static graph of `entry` (a path; relative paths resolve against the current directory). */
export function staticGraph(entry: string, options: GraphOptions = {}): ModuleGraph {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const start = resolve(entry);
  const graph: ModuleGraph = { entry: start, modules: [], builtins: new Map(), deferred: [], external: [] };
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    graph.modules.push(file);
    const found: string[] = [];
    for (const imp of transpiler.scanImports(readFileSync(file, "utf8"))) {
      const edge: ImportEdge = { from: file, specifier: imp.path, kind: imp.kind };
      const local = imp.path.startsWith(".") && SCRIPT.test(imp.path);
      if (!isStatic(imp.kind)) {
        graph.deferred.push(edge);
        if (local && options.followDeferred) found.push(resolve(dirname(file), imp.path));
        continue;
      }
      const builtin = normalizeBuiltin(imp.path);
      if (builtin) {
        const importers = graph.builtins.get(builtin) ?? [];
        if (!importers.includes(file)) importers.push(file);
        graph.builtins.set(builtin, importers);
      } else if (local) {
        // Relative script modules (JSON imports such as package.json have no imports).
        found.push(resolve(dirname(file), imp.path));
      } else {
        graph.external.push(edge);
      }
    }
    // Reversed so that modules are visited depth-first in source order.
    stack.push(...found.reverse());
  }
  return graph;
}

/**
 * The builtins a bundle imports at its top level (normalised, sorted, unique).
 * Template strings holding module source (src/ffi/mod.ts's worker) are not
 * imports, which a line-based scan would miss.
 */
export function bundleImports(code: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const out = new Set<string>();
  for (const imp of transpiler.scanImports(code)) {
    if (!isStatic(imp.kind)) continue;
    out.add(normalizeBuiltin(imp.path) ?? imp.path);
  }
  return [...out].sort();
}
