/**
 * The `buno/imports` Bun plugin. One plugin object works in both places:
 *
 * - `Bun.build({ plugins: [createDenoImportsPlugin()] })`: setup() sees a
 *   `build.config` (absent at runtime), and onResolve maps each specifier
 *   through the resolver. `Bun.build({ external })` entries are honored like
 *   `options.external`. With neither `root` nor `config`, deno.json
 *   discovery starts at the first entry point's directory.
 * - `Bun.plugin(...)` (runtime, e.g. `bun --preload buno/imports`): with
 *   neither `root` nor `config`, discovery starts at the main module's
 *   directory, as `deno run` does (under `bun test`, the working directory,
 *   as `deno test` does). Bun 1.4
 *   runs runtime onResolve only for the entry point, never for imports
 *   inside modules, so onLoad rewrites each module's import specifiers to
 *   resolved absolute paths instead (see rewrite.ts). Modules under
 *   `node_modules` and buno's own sources are excluded by the filter itself,
 *   because a runtime onLoad must return an object. onLoad stays
 *   synchronous unless a remote handler answers asynchronously: an async
 *   onLoad makes `require()` of the module throw.
 *
 * Remote (http(s)) modules, when enabled (see remote.ts): under Bun.build
 * they live in the `buno-http` namespace with the final (redirected) URL as
 * the path, and onLoad serves the cached or fetched body. At runtime an
 * http(s) import is rewritten to the cached body file, and the onLoad filter
 * also covers the cache directory, so the cached module's own imports are
 * rewritten in turn (relative ones against its URL). A dynamic import with a
 * computed specifier in a cached module calls a helper that resolves it
 * against the module's URL when it runs.
 */

import type { BunPlugin, OnLoadResult, PluginBuilder } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  createDenoResolver,
  type DenoImportsOptions,
  type DenoResolution,
  type DenoResolverOptions,
  type MaybePromise,
} from "./resolver.ts";
import { createRemoteCache, REMOTE_URL, RemoteModuleCache } from "./remote.ts";
import { loaderFor, rewriteImports, type ScriptLoader } from "./rewrite.ts";

export const PLUGIN_NAME = "buno-deno-imports";
/** Bun.build namespace of remote modules (the path is the module's final URL). */
export const REMOTE_NAMESPACE = "buno-http";

/** buno's `src/` directory: its modules never need rewriting. */
const BUNO_SRC = resolve(import.meta.dir, "..");

function escapeRegExp(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/**
 * Runtime onLoad filter: scripts outside node_modules and buno's sources,
 * plus scripts directly inside `includeDirs` (the remote module cache, which
 * may itself sit under a node_modules directory).
 * `.cjs`/`.cts` are excluded: plugin-supplied source is always evaluated as
 * ESM, and CommonJS has no `npm:`/`jsr:` imports to rewrite.
 */
export function runtimeLoadFilter(
  excludeDirs: readonly string[] = [BUNO_SRC],
  includeDirs: readonly string[] = [],
): RegExp {
  const sep = "[\\\\/]";
  const dirPattern = (d: string) => resolve(d).split(/[\\/]/).map(escapeRegExp).join(sep) + sep;
  const local = `(?!.*[\\\\/]node_modules[\\\\/])${excludeDirs.map((d) => `(?!${dirPattern(d)})`).join("")}.*`;
  const included = includeDirs.map((d) => `${dirPattern(d)}[^\\\\/]*`);
  return new RegExp(`^(?:${[...included, local].join("|")})\\.(?:ts|tsx|mts|js|jsx|mjs)$`);
}

function then<T, U>(v: MaybePromise<T>, f: (t: T) => U): MaybePromise<U> {
  return v instanceof Promise ? v.then(f) : f(v);
}

/** True when the plugin is being set up by `Bun.build` rather than `Bun.plugin`. */
function isBuildMode(build: PluginBuilder): build is PluginBuilder & { config: Bun.BuildConfig } {
  const config = (build as { config?: unknown }).config;
  return typeof config === "object" && config !== null;
}

export function createDenoImportsPlugin(options: DenoResolverOptions = {}): BunPlugin {
  return {
    name: PLUGIN_NAME,
    setup(build) {
      if (isBuildMode(build)) setupBuild(build, options);
      else setupRuntime(build, options);
    },
  };
}

/** `createDenoImportsPlugin(options)` registered with `Bun.plugin` (runtime mode). */
export function registerDenoImportsPlugin(options: DenoResolverOptions = {}): BunPlugin {
  const plugin = createDenoImportsPlugin(options);
  Bun.plugin(plugin);
  return plugin;
}

function toResult(r: DenoResolution | undefined) {
  return r ? { path: r.path, external: r.external } : undefined;
}

/**
 * `options` with discovery starting at `entry`'s directory, unless they
 * name `root` or `config`. Relative cache directories stay relative to the
 * working directory.
 */
function rootedAt(entry: string | undefined, options: DenoResolverOptions): DenoResolverOptions {
  if (entry === undefined || options.root !== undefined || options.config !== undefined) return options;
  const abs = (p: string | undefined) => (p === undefined ? undefined : resolve(p));
  return {
    ...options,
    root: dirname(resolve(entry)),
    cacheDir: abs(options.cacheDir),
    remoteCacheDir: abs(options.remoteCacheDir),
  };
}

/**
 * Bun.build's discovery start: the first entry point, as the extension
 * scanner (`prepareExtensionDeps`) does, so a bundle of an extension outside
 * the working directory sees the same deno.json the installer saw.
 */
function buildOptions(build: PluginBuilder & { config: Bun.BuildConfig }, options: DenoResolverOptions) {
  const first = (build.config.entrypoints as unknown[] | undefined)?.[0];
  return rootedAt(typeof first === "string" ? first : undefined, options);
}

/**
 * Whether this process is `bun test`: there `onTestFinished` outside a test
 * fails with a different message than in a plain `bun` process (Bun 1.4.5;
 * the same check as the polyfill's).
 */
function underBunTest(): boolean {
  try {
    (createRequire(import.meta.url)("bun:test") as { onTestFinished(fn: () => void): void }).onTestFinished(() => {});
    return true;
  } catch (e) {
    return !/outside of the test runner/.test(String((e as Error | undefined)?.message));
  }
}

/**
 * The runtime discovery start: the main module, as `deno run` does (Deno
 * finds the config from the main module's directory, not the working
 * directory). Not under `bun test`: `deno test` uses the working directory.
 */
function runtimeEntry(): string | undefined {
  let main: string | undefined;
  try {
    main = Bun.main;
  } catch {
    return undefined;
  }
  if (!main || !isAbsolute(main) || !existsSync(main) || underBunTest()) return undefined;
  return main;
}

function setupBuild(build: PluginBuilder & { config: Bun.BuildConfig }, given: DenoResolverOptions): void {
  const options = buildOptions(build, given);
  const external = [...(options.external ?? []), ...(build.config.external ?? [])];
  const remote = options.remote ?? createRemoteCache(options);
  const resolver = createDenoResolver({ ...options, external, remote });
  // Modules of the built-in cache get the buno-http namespace; a custom
  // handler's files are loaded from disk like any other file.
  const cache = remote instanceof RemoteModuleCache ? remote : undefined;
  // Without remote modules, relative imports never need the resolver.
  const filter = remote ? /.*/ : /^(?!\.\.?\/)/;
  build.onResolve({ filter }, (args) => {
    if (args.kind === "entry-point-build" || args.kind === "entry-point-run") return undefined;
    // Bun reports namespace "file" even when the importer is in the
    // buno-http namespace; its importer is then the module's URL.
    if (args.namespace !== "file" && args.namespace !== "") return undefined;
    let importer: string | undefined = args.importer || undefined;
    if (cache && importer && REMOTE_URL.test(importer)) {
      const entry = cache.lookup(importer);
      if (!entry) throw new Error(`buno/imports: remote module ${importer} is missing from ${cache.dir}`);
      importer = entry.path;
    }
    return then(resolver.resolveMaybeAsync(args.path, importer), (r) => {
      const url = r && cache && !r.external ? cache.urlForPath(r.path) : undefined;
      return url ? { path: url, namespace: REMOTE_NAMESPACE } : toResult(r);
    });
  });
  if (cache) {
    build.onLoad(
      { filter: /.*/, namespace: REMOTE_NAMESPACE },
      (args) => then(cache.load(args.path), (e) => ({ contents: readFileSync(e.path, "utf8"), loader: e.loader })),
    );
  }
}

function setupRuntime(build: PluginBuilder, given: DenoResolverOptions): void {
  const options = given.root !== undefined || given.config !== undefined ? given : rootedAt(runtimeEntry(), given);
  const remote = options.remote ?? createRemoteCache(options);
  // `external` is a bundling notion: at runtime every import must load.
  const resolver = createDenoResolver({ ...options, external: [], remote });
  const cache = remote instanceof RemoteModuleCache ? remote : undefined;
  const helper = remote ? installDynamicImportHelper(resolver) : undefined;
  build.onLoad({ filter: runtimeLoadFilter(undefined, cache?.dirs) }, (args): MaybePromise<OnLoadResult> => {
    const loader = loaderFor(args.path) ?? "js";
    const source = readFileSync(args.path, "utf8");
    // Remote modules are ESM, as in Deno: no CommonJS detection for them.
    const isRemote = remote?.urlForPath(args.path) !== undefined;
    const rewritten = rewriteImports(
      source,
      loader,
      (spec) => then(resolver.resolveMaybeAsync(spec, args.path), (r) => r?.path),
      // A computed dynamic import in a remote module resolves against its URL, not the cache file.
      isRemote && helper ? { dynamicImport: `${helper}(${JSON.stringify(args.path)}, ` } : {},
    );
    return then(rewritten, (code): OnLoadResult => {
      if (code !== undefined) return { contents: code, loader };
      return isRemote ? { contents: source, loader } : unchanged(args.path, source, loader);
    });
  });
}

/**
 * Registers the global function that computed dynamic imports of remote
 * modules call instead of `import(`, and returns the expression naming it.
 * It resolves the specifier from the importing module (relative ones
 * against its URL, bare ones through the import map) and imports the result.
 */
function installDynamicImportHelper(resolver: ReturnType<typeof createDenoResolver>): string {
  const key = `buno.imports.dynamicImport.${randomUUID()}`;
  (globalThis as Record<symbol, unknown>)[Symbol.for(key)] = (
    importer: string,
    specifier: unknown,
    importOptions?: ImportCallOptions,
  ): Promise<unknown> => {
    try {
      const spec = String(specifier);
      return Promise.resolve(resolver.resolveMaybeAsync(spec, importer)).then((r) =>
        import(r?.path ?? spec, importOptions)
      );
    } catch (e) {
      return Promise.reject(e);
    }
  };
  return `globalThis[Symbol.for(${JSON.stringify(key)})]`;
}

/** A module with nothing to rewrite (a runtime onLoad must still return it). */
function unchanged(path: string, source: string, loader: ScriptLoader): OnLoadResult {
  if (loader === "js" && looksCommonJs(source)) return loadCommonJs(path, source);
  return { contents: source, loader };
}

const CJS_USAGE = /\b(?:module\.exports\b|exports\.[\w$]+\s*=|exports\[)/;

/** A `.js` module without ESM syntax that assigns CommonJS exports. */
function looksCommonJs(source: string): boolean {
  if (!CJS_USAGE.test(source) || source.includes("import.meta")) return false;
  try {
    const t = new Bun.Transpiler({ loader: "js" });
    const { exports } = t.scan(source);
    if (exports.length > 0) return false;
    return !t.scanImports(source).some((i) => i.kind === "import-statement");
  } catch {
    return false;
  }
}

/**
 * Plugin-supplied source is always ESM, so a CommonJS `.js` module outside
 * node_modules is evaluated here and handed over as an object module.
 * `default` is the `module.exports` value, as for a native CommonJS import.
 */
function loadCommonJs(path: string, source: string): OnLoadResult {
  const module = { exports: {} as unknown, id: path, filename: path };
  const fn = new Function("exports", "require", "module", "__filename", "__dirname", source) as (
    ...args: unknown[]
  ) => void;
  fn(module.exports, createRequire(path), module, path, dirname(path));
  const e = module.exports;
  const props = typeof e === "object" && e !== null ? (e as Record<string, unknown>) : {};
  return { exports: "default" in props ? { ...props } : { ...props, default: e }, loader: "object" };
}

/**
 * Plugin options from `BUNO_DENO_CONFIG`, `BUNO_IMPORTS_CACHE_DIR`,
 * `BUNO_REMOTE_CACHE_DIR` and `BUNO_ALLOW_REMOTE` (`1`/`true`/`yes`/`on`,
 * `0`/`false`/`no`/`off` (no remote modules even with a cache directory), or
 * `cache-only`; anything else is an error).
 */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): DenoImportsOptions {
  const options: DenoImportsOptions = {};
  const config = env.BUNO_DENO_CONFIG;
  if (config) options.config = config === "none" ? false : config;
  if (env.BUNO_IMPORTS_CACHE_DIR) options.cacheDir = env.BUNO_IMPORTS_CACHE_DIR;
  if (env.BUNO_REMOTE_CACHE_DIR) options.remoteCacheDir = env.BUNO_REMOTE_CACHE_DIR;
  const allow = env.BUNO_ALLOW_REMOTE?.trim().toLowerCase();
  if (allow) {
    if (["1", "true", "yes", "on"].includes(allow)) options.allowRemote = true;
    else if (["0", "false", "no", "off"].includes(allow)) options.allowRemote = false;
    else if (allow === "cache-only") options.allowRemote = "cache-only";
    else {
      throw new Error(
        `BUNO_ALLOW_REMOTE must be 1/true, 0/false or cache-only (got ${JSON.stringify(env.BUNO_ALLOW_REMOTE)})`,
      );
    }
  }
  return options;
}
