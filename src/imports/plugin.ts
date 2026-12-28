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
 * rewritten in turn (relative ones against its URL).
 *
 * At runtime a dynamic import with a computed specifier calls a helper that
 * resolves it when it runs (in a cached remote module, against the module's
 * URL), so an `npm:` / `jsr:` specifier or import-map key built at run time
 * resolves as a literal one does. A package that is not prepared is
 * installed then (`installMissing`), when remote modules are fetched, as
 * Deno installs a package the first time an import reaches it.
 *
 * A runtime onLoad is told only the path, never the `type` an import asked
 * for, so a script imported as something else (`with { type: "text" }`) is
 * rewritten to its path plus a query (see `nativeTypeSpecifier`): the filter
 * then skips it and Bun loads the file itself, as that type. Bun.build tells
 * its hooks no more, and loads a path onResolve answered by its extension:
 * there the import's `type` is read from the importing module, and the file
 * goes to a namespace whose onLoad names that loader (see `BUILD_TYPES`).
 *
 * Under Bun.build, a `.wasm` import without a `type` attribute is a
 * WebAssembly module, as in Deno 2.1+ (wasm-bindgen's glue for Deno does
 * `import * as wasm from "./x.wasm"`), where Bun would give the file's path:
 * see `wasmModuleSource`. At runtime such imports are still Bun's: a runtime
 * onLoad is never told an import's `type`, and node_modules is not rewritten.
 *
 * At runtime a local file whose extension Bun has no script loader for, and
 * which it does not load as data or an asset (`.snap`, `.tmpl`), is loaded as
 * JavaScript, as Deno does: see `runtimeLoadFilter`.
 *
 * Source a runtime plugin supplies only runs as an ES module. A CommonJS
 * `.js` module is therefore evaluated here (see `loadCommonJs`), and any
 * other module Bun would compile as CommonJS is kept an ES module (see
 * `asEsModule`).
 *
 * `undici` is the npm package where one is installed, not Bun's module of that
 * name: see undici.ts.
 */

import type { BunPlugin, OnLoadResult, PluginBuilder } from "bun";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  createDenoResolver,
  type DenoImportsOptions,
  type DenoResolution,
  type DenoResolverOptions,
  type MaybePromise,
} from "./resolver.ts";
import { compileWasmFile, wasmImportModules } from "./files.ts";
import { createRemoteCache, REMOTE_URL, remoteModeFor, RemoteModuleCache } from "./remote.ts";
import { externalMatcher } from "./specifiers.ts";
import {
  findDynamicImportCalls,
  hasModuleSyntax,
  importTypeAttributes,
  importTypes,
  loaderFor,
  mayHaveImportAttributes,
  NON_SCRIPT_TYPES,
  rewriteImports,
  type ScriptLoader,
  withoutCommonJsGlobals,
} from "./rewrite.ts";
import {
  createUndiciRedirect,
  installedUndici,
  packageDir as nodeModulesPackageDir,
  redirectMocks,
  redirectUndici,
  UNDICI,
} from "./undici.ts";

export const PLUGIN_NAME = "buno-deno-imports";
/** Bun.build namespace of remote modules (the path is the module's final URL). */
export const REMOTE_NAMESPACE = "buno-http";
/**
 * Import types the plugin loads itself under Bun.build, each in the
 * namespace `buno-typed-<type>` (the path is the file's, spelled as
 * `typedPath` does). Bun (1.4) loads a path an onResolve hook answered by its
 * extension, whatever `type` the import asks for, so a script the resolver
 * found would be bundled as code.
 */
const BUILD_TYPES = ["text", "file", "json", "jsonc", "toml", "yaml"] as const;
type BuildType = (typeof BUILD_TYPES)[number];
const typedNamespace = (type: BuildType) => `buno-typed-${type}`;
/**
 * `path` spelled differently for each type (`/dir/./x.ts`, `/dir/././x.ts`):
 * Bun (1.4) takes two namespaces' modules of one path for the same module, so
 * a script imported as text and as a module would be bundled as only one of
 * them. It still names the file, and its last component, which Bun names an
 * emitted asset after, is unchanged (a `?query` would end up in that name).
 */
function typedPath(path: string, type: BuildType): string {
  const name = basename(path);
  return `${path.slice(0, path.length - name.length)}${`.${sep}`.repeat(BUILD_TYPES.indexOf(type) + 1)}${name}`;
}
/**
 * Bun.build namespace of `.wasm` files imported as modules: see
 * `wasmModuleSource`. The path is the file's plus `WASM_MODULE_QUERY`, since
 * Bun (1.4) takes two namespaces' modules of one path for the same module,
 * and the binary is also bundled, as an asset, under its own path.
 */
export const WASM_NAMESPACE = "buno-wasm";
const WASM_MODULE_QUERY = "?buno-wasm-module";
/** Marks a wasm module's import of its own binary, which Bun emits as an asset. */
const WASM_ASSET_QUERY = "?buno-wasm-asset";
const WASM_IMPORT = /\.wasm(?:\?buno-wasm-asset)?$/i;

/**
 * Marks an import that carries a `type` in the source Bun.build is given, where
 * its hooks could not tell the type: `buno-typed:text:./x.ts`. (See `buildSource`.)
 */
const TYPED_IMPORT = /^buno-typed:([a-z]+):([^]*)$/;
const markTyped = (specifier: string, type: string) => `buno-typed:${type}:${specifier}`;

/** Scripts that may be ES modules (`.cjs` and `.cts` never are). */
const ES_MODULE_FILE = /\.m?[jt]sx?$/i;
const BUILD_SCRIPT_LOADERS = ["ts", "tsx", "js", "jsx"] as const;

/** buno's `src/` directory: its modules never need rewriting. */
const BUNO_SRC = resolve(import.meta.dir, "..");

function escapeRegExp(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/**
 * Extensions the runtime onLoad leaves to Bun: those Bun loads as something
 * other than a script (its own loaders), common binary and asset types,
 * types other Bun plugins load (buno's onLoad runs first and always answers,
 * so it would serve a `.svelte` or `.scss` file as JavaScript before such a
 * plugin saw it), and CommonJS (`.cjs`/`.cts`: plugin-supplied source is
 * always evaluated as ESM, and CommonJS has no `npm:`/`jsr:` imports to
 * rewrite). Matched in any case.
 */
export const NATIVE_EXTENSIONS: readonly string[] = [
  // Bun's own loaders, and CommonJS.
  "cjs", "cts", "json", "jsonc", "json5", "toml", "yaml", "yml", "txt", "text", "wasm", "node",
  "css", "html", "htm", "md", "markdown", "xml", "sh", "sqlite", "sqlite3", "db",
  // Binary and asset types.
  "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "bmp", "tif", "tiff",
  "woff", "woff2", "ttf", "otf", "eot", "mp3", "mp4", "m4a", "wav", "ogg", "flac", "aac", "webm", "mov",
  "pdf", "zip", "gz", "tgz", "br", "zst", "tar", "bin", "map",
  // Types other Bun plugins load.
  "svelte", "vue", "astro", "mdx", "scss", "sass", "less", "styl", "stylus", "pcss", "postcss", "graphql", "gql",
];

/** `s` as a pattern that matches it in any case, without the `i` flag. */
function anyCase(s: string): string {
  const letter = (c: string) => `[${c.toLowerCase()}${c.toUpperCase()}]`;
  return [...s].map((c) => (c.toLowerCase() === c.toUpperCase() ? escapeRegExp(c) : letter(c))).join("");
}

/**
 * Runtime onLoad filter: modules outside node_modules and buno's sources,
 * plus modules directly inside `includeDirs` (the remote module cache, which
 * may itself sit under a node_modules directory).
 *
 * A module is a script (`.ts`, `.tsx`, `.mts`, `.js`, `.jsx`, `.mjs`) or a
 * file with any other extension not in `NATIVE_EXTENSIONS`: Deno loads a
 * local file of an unknown extension as JavaScript, where Bun would give its
 * path (`@std/testing/snapshot` imports `__snapshots__/*.snap` files as
 * modules). The onLoad serves such a file with the `js` loader. Extensionless
 * files, and paths with a query (see `TYPED_IMPORT_QUERY`), are left to Bun.
 */
export function runtimeLoadFilter(
  excludeDirs: readonly string[] = [BUNO_SRC],
  includeDirs: readonly string[] = [],
): RegExp {
  const sep = "[\\\\/]";
  const dirPattern = (d: string) => resolve(d).split(/[\\/]/).map(escapeRegExp).join(sep) + sep;
  const local = `(?!.*[\\\\/]node_modules[\\\\/])${excludeDirs.map((d) => `(?!${dirPattern(d)})`).join("")}.*`;
  const included = includeDirs.map((d) => `${dirPattern(d)}[^\\\\/]*`);
  const scripts = "(?:ts|tsx|mts|js|jsx|mjs)$";
  const native = `(?:${NATIVE_EXTENSIONS.map(anyCase).join("|")})$`;
  const other = `(?!${native})[^.\\\\/?#]+$`;
  // Windows paths are case-insensitive: `c:\x` and `C:\X` name the same directory.
  return new RegExp(
    `^(?:${[...included, local].join("|")})\\.(?:${scripts}|${other})`,
    process.platform === "win32" ? "i" : "",
  );
}

/**
 * The query that marks a script imported as one of `NON_SCRIPT_TYPES` (with
 * any other `type` a script stays a module, which the runtime onLoad must
 * keep rewriting). It is
 * the same for every type, so such imports of one file share a specifier, as
 * they share the path without the plugin.
 */
const TYPED_IMPORT_QUERY = "?buno-typed-import";

/** A function giving the specifier that makes Bun itself load an import of the given `type`. */
type NativeTypeSpecifier = (
  path: string | undefined,
  specifier: string,
  importer: string,
  type: string | undefined,
) => string | undefined;

/**
 * For an import whose `type` attribute is one of `NON_SCRIPT_TYPES` and whose
 * file the runtime onLoad (`filter`) would load as a module: the file's path
 * plus `TYPED_IMPORT_QUERY`, which keeps it out of the filter (Bun reads the
 * file without the query). `path` is the resolver's answer, or undefined
 * when Bun resolves `specifier` itself. Otherwise `path`, unchanged.
 */
function nativeTypeSpecifier(filter: RegExp): NativeTypeSpecifier {
  return (path, specifier, importer, type) => {
    if (type === undefined || !NON_SCRIPT_TYPES.has(type)) return path;
    let target = path;
    if (target === undefined) {
      try {
        target = Bun.resolveSync(specifier, dirname(importer));
      } catch {
        return undefined; // Bun reports it when the import runs.
      }
    }
    return filter.test(target) ? `${target}${TYPED_IMPORT_QUERY}` : path;
  };
}

/** The `type` attribute an `import()` call's options ask for. */
function typeAttribute(options: ImportCallOptions | undefined): string | undefined {
  const type = (options?.with as Record<string, unknown> | undefined)?.type;
  return typeof type === "string" ? type : undefined;
}

function then<T, U>(v: MaybePromise<T>, f: (t: T) => MaybePromise<U>): MaybePromise<U> {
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
    packageCacheDir: abs(options.packageCacheDir),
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

/** The import kinds of script modules: the only ones the resolver applies to under Bun.build. */
const SCRIPT_IMPORT_KINDS: ReadonlySet<string> = new Set([
  "import-statement",
  "require-call",
  "require-resolve",
  "dynamic-import",
]);
/** An HTML entry point: Bun reports its `<script src>` as an import statement. */
const HTML_FILE = /\.html?$/i;

/** The directory in `node_modules` of the package `path` is in; else `path`. */
const packageDir = (path: string): string => nodeModulesPackageDir(path) ?? path;

/**
 * Whether a package `dir` is in may replace some of its own files for browsers:
 * a `package.json` there or above has a `browser` field that lists files.
 */
function replacesFilesForBrowsers(dir: string): boolean {
  for (let at = resolve(dir);; at = dirname(at)) {
    try {
      const { browser } = JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as { browser?: unknown };
      if (typeof browser === "object" && browser !== null) return true;
    } catch {
      // None here, or not one Bun can read.
    }
    if (dirname(at) === at) return false;
  }
}

/** A filter for the relative specifiers `external` entries match (see `externalMatcher`); undefined when none can. */
function relativeExternalFilter(entries: readonly string[]): RegExp | undefined {
  const patterns = entries.filter((e) => e.includes("*") || /^\.\.?(?:\/|$)/.test(e)).map((e) => {
    const star = e.indexOf("*");
    return star < 0 ? `${escapeRegExp(e)}(?:/.*)?` : `${escapeRegExp(e.slice(0, star))}.*${escapeRegExp(e.slice(star + 1))}`;
  });
  return patterns.length === 0 ? undefined : new RegExp(`^(?=\\.\\.?/)(?:${patterns.join("|")})$`);
}

function setupBuild(build: PluginBuilder & { config: Bun.BuildConfig }, given: DenoResolverOptions): void {
  const options = buildOptions(build, given);
  const external = [...(options.external ?? []), ...(build.config.external ?? [])];
  const remote = options.remote ?? createRemoteCache(options);
  const resolver = createDenoResolver({ ...options, external, remote });
  // Modules of the built-in cache get the buno-http namespace; a custom
  // handler's files are loaded from disk like any other file.
  const cache = remote instanceof RemoteModuleCache ? remote : undefined;
  /** Files given in memory (Bun.build's `files`), which replace those on disk, by absolute path. */
  const inMemory = new Map(Object.entries(build.config.files ?? {}).map(([path, content]) => [resolve(path), content]));
  /** The file at `path`, from memory or from disk, as an onLoad may answer it; a promise for a Blob. Throws when there is none. */
  const readContents = (path: string): MaybePromise<string | Uint8Array> => {
    const given = inMemory.get(resolve(path));
    if (given === undefined) return readFileSync(path);
    if (typeof given === "string") return given;
    if (given instanceof Blob) return given.bytes();
    return ArrayBuffer.isView(given) ? new Uint8Array(given.buffer, given.byteOffset, given.byteLength) : new Uint8Array(given);
  };
  const readScript = (path: string): MaybePromise<string> =>
    then(readContents(path), (c) => (typeof c === "string" ? c : new TextDecoder("utf-8", { ignoreBOM: true }).decode(c)));
  // The `type` attribute of each import of a module, by specifier: Bun.build tells onResolve none of them.
  // `buildSource` notes them; a module it was not asked about (another plugin's, or CommonJS) is read here.
  const attributes = new Map<string, Map<string, string | undefined>>();
  const typeOf = (specifier: string, importer: string | undefined): string | undefined => {
    if (!importer) return undefined;
    let types = attributes.get(importer);
    if (!types) {
      const loader = loaderFor(importer);
      try {
        const source = loader === undefined ? "" : readScript(importer);
        // (A Blob cannot be read synchronously.)
        types = typeof source === "string" && mayHaveImportAttributes(source)
          ? importTypeAttributes(source, { jsx: loader === "tsx" || loader === "jsx" })
          : new Map();
      } catch {
        types = new Map(); // Not a file on disk (another plugin's module).
      }
      attributes.set(importer, types);
    }
    return types.get(specifier);
  };
  /** The loader a script or JSON file gets by itself: an import's `type` is only seen to when it asks for another. */
  const ownLoader = (path: string): string | undefined =>
    cache?.entryForPath(path)?.loader ?? loaderFor(path) ?? (/\.json$/i.test(path) ? "json" : undefined);
  // A `.wasm` import without a `type` attribute is a WebAssembly module, as in Deno.
  // Registered first: the general hook below does not see relative specifiers.
  // Only for ES module output: the module instantiates the binary with top-level await.
  const isExternal = externalMatcher(external);
  const wasmModules = (build.config.format ?? "esm") === "esm";
  const asModule = (path: string) => ({ path: path + WASM_MODULE_QUERY, namespace: WASM_NAMESPACE });
  build.onResolve({ filter: WASM_IMPORT }, (args) => {
    if (args.path.endsWith(WASM_ASSET_QUERY)) {
      return { path: args.path.slice(0, -WASM_ASSET_QUERY.length), namespace: typedNamespace("file") };
    }
    if (!wasmModules || isExternal(args.path)) return undefined;
    if (args.kind !== "import-statement" && args.kind !== "dynamic-import") return undefined;
    if (args.namespace !== "file" && args.namespace !== "") return undefined;
    const importer = args.importer;
    if (!importer || REMOTE_URL.test(importer) || HTML_FILE.test(importer)) return undefined;
    if (typeOf(args.path, importer) !== undefined) return undefined;
    if (/^\.\.?[\\/]/.test(args.path) || isAbsolute(args.path)) return asModule(resolve(dirname(importer), args.path));
    return then(
      resolver.resolveMaybeAsync(args.path, importer),
      (r) => (r && !r.external && /\.wasm$/i.test(r.path) ? asModule(r.path) : undefined),
    );
  });
  build.onLoad(
    { filter: /.*/, namespace: WASM_NAMESPACE },
    (args) => ({ contents: wasmModuleSource(args.path.slice(0, -WASM_MODULE_QUERY.length)), loader: "js" }),
  );
  /** The file a remote importer's URL is cached in; any other importer as it is. */
  const importerFile = (importer: string | undefined): string | undefined => {
    if (!cache || !importer || !REMOTE_URL.test(importer)) return importer || undefined;
    const entry = cache.lookup(importer);
    if (!entry) throw new Error(`@swamp-club/buno/imports: remote module ${importer} is missing from ${cache.dir}`);
    return entry.path;
  };
  const asTyped = (path: string, type: BuildType) => ({ path: typedPath(path, type), namespace: typedNamespace(type) });
  /** Scripts (or packages) imported as a type Bun sees to: the onLoad below must not make modules of them. */
  const leftToBun = new Set<string>();
  const isPath = (specifier: string) => /^\.\.?[\\/]/.test(specifier) || isAbsolute(specifier);
  /** The file Bun itself bundles for `specifier`; undefined when there is none (an external, a builtin). */
  const bunFile = (specifier: string, importer: string | undefined): string | undefined => {
    if (isExternal(specifier) || (!isPath(specifier) && build.config.packages === "external")) return undefined;
    const from = importer ? dirname(importer) : process.cwd();
    // One given in memory Bun (1.4) finds by its exact path only.
    if (isPath(specifier) && inMemory.has(resolve(from, specifier))) return resolve(from, specifier);
    try {
      const path = Bun.resolveSync(specifier, from);
      return isAbsolute(path) && !isExternal(path) ? path : undefined;
    } catch {
      return undefined; // Bun reports it, or leaves an `import()` in a `try` to fail when it runs.
    }
  };
  /**
   * Whether the bundler surely takes the file `Bun.resolveSync` finds: a
   * package's `exports` depend on the build's `target` and `conditions`, the
   * build may name a `tsconfig` with other `paths`, and for browsers a package
   * can replace its own files.
   */
  const bundledAlike = (specifier: string, importer: string | undefined): boolean => {
    const { target = "browser", conditions = [], tsconfig } = build.config;
    return isPath(specifier)
      ? target !== "browser" || !replacesFilesForBrowsers(importer ? dirname(importer) : process.cwd())
      : target === "bun" && conditions.length === 0 && tsconfig === undefined;
  };
  /**
   * The answer to an import of `specifier` (which the resolver answered with
   * `r`) as `type`, where Bun would load the file by its extension: see
   * BUILD_TYPES. A script Bun finds itself is such a file too: the onLoad below
   * is not told the type, and would make a module of it. undefined when Bun does
   * as the import asks. `mixed`: the module also imports `specifier` otherwise,
   * which Bun (1.4) would take for the same import.
   */
  const typedFile = (
    specifier: string,
    type: string,
    importer: string | undefined,
    r: DenoResolution | undefined,
    mixed: boolean,
  ) => {
    if (r?.external) return undefined;
    const path = r?.path ?? bunFile(specifier, importer);
    if (path === undefined) return undefined;
    const own = ownLoader(path);
    // (A path a hook answered Bun loads by its extension, a stylesheet or an HTML page too.)
    if (own === type || (own === undefined && !mixed && !r)) return undefined;
    const typed = BUILD_TYPES.find((t) => t === type);
    if (typed && (r || bundledAlike(specifier, importer))) return asTyped(path, typed);
    // Which of the package's files Bun takes is not known here.
    if (NON_SCRIPT_TYPES.has(type)) leftToBun.add(r || isPath(specifier) ? path : packageDir(path));
    return undefined;
  };
  const isRelative = (specifier: string) => /^\.\.?\//.test(specifier);
  /** Whether Bun would leave `undici` to its own module, about which it asks no hook, where the package belongs in the bundle. */
  const bundlesUndici = build.config.target === "bun" && build.config.packages !== "external" && !isExternal(UNDICI);
  /** `source` importing the `undici` that `importer` gets; undefined when nothing changes. */
  const withUndici = (source: string, loader: ScriptLoader, importer: string): MaybePromise<string | undefined> =>
    !bundlesUndici ? undefined : redirectUndici(source, loader, () =>
      then(
        resolver.resolveMaybeAsync(UNDICI, importer),
        (r) => (r ? (r.external ? undefined : r.path) : installedUndici(dirname(importer))),
      ));
  /**
   * What Bun.build is given for the `source` of the script `importer` (fetched
   * from `url`, for a remote one); undefined for the source as it is. Besides
   * `withoutCommonJsGlobals`, it answers what the hooks cannot. An import the
   * plugin loads as another type is marked with it when the module imports the
   * specifier in other ways too (a hook is told the specifier only) or it is
   * relative (no hook sees those: see the filter below). In a remote module any
   * other relative specifier becomes its URL.
   */
  const buildSource = (source: string, loader: ScriptLoader, importer: string, url?: string): MaybePromise<string | undefined> => {
    const types = importTypes(source, loader);
    attributes.set(importer, new Map([...types].map(([specifier, t]) => [specifier, t.size === 1 ? [...t][0] : undefined])));
    const marks = (specifier: string, type: string, mixed: boolean): MaybePromise<boolean> => {
      try {
        const marked = then(
          resolver.resolveMaybeAsync(specifier, importer),
          (r) => typedFile(specifier, type, importer, r, mixed) !== undefined,
        );
        return marked instanceof Promise ? marked.catch(() => false) : marked;
      } catch {
        return false; // The hook reports it.
      }
    };
    const answered = types.size === 0 && url === undefined
      ? undefined
      : rewriteImports(source, loader, (specifier, type) => {
        const other = url !== undefined && isRelative(specifier) && !isExternal(specifier) ? new URL(specifier, url).href : undefined;
        const mixed = (types.get(specifier)?.size ?? 1) > 1;
        if (type === undefined || !(mixed || isRelative(specifier))) return other;
        return then(marks(specifier, type, mixed), (marked) => (marked ? markTyped(specifier, type) : other));
      }, { escapes: url !== undefined, require: url !== undefined });
    return then(answered, (text) =>
      then(
        withUndici(text ?? source, loader, importer),
        (redirected) => withoutCommonJsGlobals(redirected ?? text ?? source, loader) ?? redirected ?? text,
      ));
  };
  build.onResolve({ filter: TYPED_IMPORT }, (args) => {
    const [, type, specifier] = TYPED_IMPORT.exec(args.path)!;
    const importer = importerFile(args.importer);
    return then(resolver.resolveMaybeAsync(specifier!, importer), (r) => typedFile(specifier!, type!, importer, r, true));
  });
  // Bun (1.4.5) ignores a package's `sideEffects: false` for each module whose import a hook's filter matched, whatever
  // the hook answers, so the filter leaves out relative imports (`buildSource` sees to those). The modules of a custom
  // remote handler are files like any other, though: only the resolver knows what their relative imports are.
  const skipped = remote && !cache ? [] : ["\\.\\.?\\/"];
  // Bun does not find an entry point given in memory once an onResolve hook was asked about it.
  // (Under `Bun.serve`, which takes plugins too, the config has no entry points.)
  for (const e of (build.config.entrypoints as string[] | undefined) ?? []) {
    if (inMemory.has(resolve(e))) skipped.push(`${e.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")}$`);
  }
  const filter = skipped.length === 0 ? /.*/ : new RegExp(`^(?!${skipped.join("|")})`);
  // The relative imports `external` names, which that leaves out.
  const relativeExternal = relativeExternalFilter(external);
  if (relativeExternal) {
    build.onResolve({ filter: relativeExternal }, (args) =>
      SCRIPT_IMPORT_KINDS.has(args.kind) && !HTML_FILE.test(args.importer) && isExternal(args.path)
        ? { path: args.path, external: true }
        : undefined);
  }
  build.onResolve({ filter }, (args) => {
    // Entry points, what a stylesheet refers to (`@import`, `url()`) and an HTML
    // page's `<script src>` are not Deno imports: Bun keeps or bundles them itself.
    if (!SCRIPT_IMPORT_KINDS.has(args.kind) || HTML_FILE.test(args.importer)) return undefined;
    // Bun reports namespace "file" even when the importer is in the
    // buno-http namespace; its importer is then the module's URL.
    if (args.namespace !== "file" && args.namespace !== "") return undefined;
    const importer = importerFile(args.importer);
    return then(resolver.resolveMaybeAsync(args.path, importer), (r) => {
      if (!r?.external && args.kind !== "require-call" && args.kind !== "require-resolve") {
        const type = typeOf(args.path, importer);
        // A specifier that does not end in `.wasm` (an import-map key) but resolves to one: a module too, as above.
        if (
          r && type === undefined && wasmModules && /\.wasm$/i.test(r.path) && !REMOTE_URL.test(args.importer) &&
          !cache?.urlForPath(r.path)
        ) {
          return asModule(r.path);
        }
        const typed = type === undefined ? undefined : typedFile(args.path, type, importer, r, false);
        if (typed) return typed;
      }
      const url = r && cache && !r.external ? cache.urlForPath(r.path) : undefined;
      return url ? { path: url, namespace: REMOTE_NAMESPACE } : toResult(r);
    });
  });
  for (const type of BUILD_TYPES) {
    build.onLoad(
      { filter: /.*/, namespace: typedNamespace(type) },
      (args) => then(readContents(args.path), (contents) => ({ contents, loader: type })),
    );
  }
  if (cache) {
    build.onLoad({ filter: /.*/, namespace: REMOTE_NAMESPACE }, (args) =>
      then(cache.load(args.path), (e) => {
        const source = readFileSync(e.path, "utf8");
        const script = BUILD_SCRIPT_LOADERS.find((l) => l === e.loader);
        return then(
          script && buildSource(source, script, e.path, args.path),
          (contents) => ({ contents: contents ?? source, loader: e.loader }),
        );
      }));
  }
  // A script nothing changes is left to Bun (undefined).
  build.onLoad({ filter: ES_MODULE_FILE }, (args) => {
    // Bun.build's `loader` may give the extension another one.
    const loader = BUILD_SCRIPT_LOADERS.find((l) => l === args.loader);
    if (loader === undefined || (args.namespace && args.namespace !== "file")) return undefined;
    if (leftToBun.has(args.path) || leftToBun.has(packageDir(args.path))) return undefined;
    let source: MaybePromise<string>;
    try {
      // (The path of a file in memory is its key, which may be relative.)
      source = readScript(args.path);
    } catch {
      return undefined; // Not a file on disk: Bun reports it.
    }
    return then(source, (text) =>
      then(
        buildSource(text, loader, args.path),
        (contents) => (contents === undefined ? undefined : { contents, loader }),
      ));
  });
  // `.cjs` and `.cts` need nothing else.
  if (bundlesUndici) {
    build.onLoad({ filter: /\.c[jt]s$/i }, (args) => {
      const loader = BUILD_SCRIPT_LOADERS.find((l) => l === args.loader);
      if (loader === undefined || (args.namespace && args.namespace !== "file")) return undefined;
      let source: MaybePromise<string>;
      try {
        source = readScript(args.path);
      } catch {
        return undefined; // Not a file on disk: Bun reports it.
      }
      return then(source, (text) =>
        then(
          withUndici(text, loader, args.path),
          (contents) => (contents === undefined ? undefined : { contents, loader }),
        ));
    });
  }
}

/**
 * The module Bun.build is given for a `.wasm` file imported as a module, as
 * Deno (2.1+) loads one: the binary is compiled and instantiated (top-level
 * await), each of its imports' modules is imported to satisfy them, and its
 * instance exports are the module's exports. The export and import names are
 * read from the binary now, so the exports can be declared statically. The
 * binary itself becomes an asset, read from beside the bundle when it runs.
 * Relative import modules (wasm-bindgen's `./x.internal.js`) are resolved
 * against the binary's directory, bare ones are left to the import map.
 */
function wasmModuleSource(path: string): string {
  let module: WebAssembly.Module;
  try {
    module = compileWasmFile(path);
  } catch (e) {
    throw new Error(`@swamp-club/buno/imports: ${(e as Error).message}`);
  }
  const q = JSON.stringify;
  const lines: string[] = [`import __buno_wasm_path from ${q(path + WASM_ASSET_QUERY)};`];
  const importModules = wasmImportModules(module);
  importModules.forEach((name, i) => {
    const spec = /^\.\.?\//.test(name) ? resolve(dirname(path), name) : name;
    lines.push(`import * as __buno_wasm_i${i} from ${q(spec)};`);
  });
  lines.push(
    `const __buno_wasm_url = /^(?:[a-z][a-z\\d+.-]*:|\\/)/i.test(__buno_wasm_path) ? __buno_wasm_path : new URL(__buno_wasm_path, import.meta.url);`,
    `const { instance: __buno_wasm_instance } = await WebAssembly.instantiate(await Bun.file(__buno_wasm_url).bytes(), {`,
    ...importModules.map((name, i) => `  ${q(name)}: __buno_wasm_i${i},`),
    `});`,
  );
  const exports = WebAssembly.Module.exports(module);
  exports.forEach((e, i) => lines.push(`const __buno_wasm_e${i} = __buno_wasm_instance.exports[${q(e.name)}];`));
  if (exports.length > 0) lines.push(`export { ${exports.map((e, i) => `__buno_wasm_e${i} as ${q(e.name)}`).join(", ")} };`);
  return `${lines.join("\n")}\n`;
}

function setupRuntime(build: PluginBuilder, given: DenoResolverOptions): void {
  const options = given.root !== undefined || given.config !== undefined ? given : rootedAt(runtimeEntry(), given);
  const remote = options.remote ?? createRemoteCache(options);
  // `external` is a bundling notion: at runtime every import must load.
  // Packages are installed on demand with the same network permission as remote modules.
  const installMissing = options.installMissing ?? remoteModeFor(options) === "fetch";
  const resolver = createDenoResolver({ ...options, external: [], remote, installMissing });
  const cache = remote instanceof RemoteModuleCache ? remote : undefined;
  const filter = runtimeLoadFilter(undefined, cache?.dirs);
  const undici = createUndiciRedirect(resolver.rootDir, PLUGIN_NAME);
  if (underBunTest()) redirectMocks();
  const native = nativeTypeSpecifier(filter);
  /** `path`, the resolver's answer to an import, as the import is to be written: see `nativeTypeSpecifier`. */
  const asType: NativeTypeSpecifier = (path, specifier, importer, type) => {
    // (`loadCommonJs` passes on Bun's answer, which for `undici` is the name.)
    const file = path === undefined || path === UNDICI
      ? (specifier === UNDICI ? installedUndici(dirname(importer)) : undefined) ?? path
      : path;
    undici.reached(specifier, file, importer);
    return native(file, specifier, importer, type);
  };
  const helper = installDynamicImportHelper(resolver, asType);
  build.onLoad({ filter }, (args): MaybePromise<OnLoadResult> => {
    const loader = loaderFor(args.path) ?? "js";
    const source = readFileSync(args.path, "utf8");
    // Remote modules are ESM, as in Deno: no CommonJS detection for them.
    const isRemote = remote?.urlForPath(args.path) !== undefined;
    const rewritten = rewriteImports(
      source,
      loader,
      (spec, type) =>
        then(resolver.resolveMaybeAsync(spec, args.path), (r) => asType(r?.path, spec, args.path, type)),
      // The module's own `import()` loads what the helper does not resolve, from the module.
      { dynamicImport: `${helper}(${JSON.stringify(args.path)}, (s, o) => import(s, o), `, escapes: isRemote },
    );
    return then(rewritten, (code): OnLoadResult => {
      const contents = code ?? source;
      // A CommonJS module stays one whether or not a specifier in it was rewritten.
      return (isRemote ? undefined : commonJsModule(args.path, contents, loader, asType)) ??
        { contents: asEsModule(contents, loader), loader };
    });
  });
}

/** The names that make Bun's parser take a module without `import` / `export` for CommonJS. */
const CJS_VARIABLES = /\b(?:require|module|exports|__filename|__dirname)\b/;

/**
 * `source` as Bun must be given it to run it as an ES module. Bun (1.4)
 * compiles a module that has no `import` / `export` statement and names
 * `require`, `module`, `exports`, `__filename` or `__dirname` as CommonJS,
 * and never runs it when a plugin supplied its source: the import succeeds
 * and nothing happens. An empty export keeps such a module (a script that
 * only calls `require()`, in any of the script extensions) an ES module, in
 * which Bun still provides `require`, `__filename` and `__dirname`.
 */
function asEsModule(source: string, loader: ScriptLoader): string {
  if (!CJS_VARIABLES.test(source)) return source;
  try {
    if (hasModuleSyntax(source, loader)) return source;
  } catch {
    return source; // Bun reports the syntax error when it loads the module.
  }
  return `${source}\nexport {};\n`;
}

/**
 * Registers the global function that computed dynamic imports call instead
 * of `import(`, and returns the expression naming it. It resolves the
 * specifier from the importing module (in a remote module, relative ones
 * against its URL; bare ones through the import map; `npm:` / `jsr:`
 * packages, installing them when they are missing) and imports the result,
 * as the type its options ask for, with `nativeImport`: the module's own
 * `import()`, so what the resolver leaves alone (relative paths of a local
 * module, `node:`, packages from node_modules) resolves from the module.
 */
function installDynamicImportHelper(
  resolver: ReturnType<typeof createDenoResolver>,
  asType: NativeTypeSpecifier,
): string {
  const key = `buno.imports.dynamicImport.${randomUUID()}`;
  (globalThis as Record<symbol, unknown>)[Symbol.for(key)] = (
    importer: string,
    nativeImport: (specifier: string, options?: ImportCallOptions) => Promise<unknown>,
    specifier: unknown,
    importOptions?: ImportCallOptions,
  ): Promise<unknown> => {
    try {
      const spec = String(specifier);
      return Promise.resolve(resolver.resolveMaybeAsync(spec, importer)).then((r) =>
        nativeImport(asType(r?.path, spec, importer, typeAttribute(importOptions)) ?? spec, importOptions)
      );
    } catch (e) {
      return Promise.reject(e);
    }
  };
  return `globalThis[Symbol.for(${JSON.stringify(key)})]`;
}

/**
 * The object module for a local CommonJS `.js` file, or undefined when
 * `source` is an ES module (`.mjs` always is) and Bun should load it as
 * source text.
 */
function commonJsModule(
  path: string,
  source: string,
  loader: ScriptLoader,
  asType: NativeTypeSpecifier,
): OnLoadResult | undefined {
  if (loader !== "js" || /\.mjs$/i.test(path) || !looksCommonJs(source)) return undefined;
  return loadCommonJs(path, source, asType);
}

/**
 * `module.exports`, `exports.x =`, `exports[`, `require.main`, and `exports`
 * handed to a function (`__exportStar(…, exports)`).
 */
const CJS_USAGE = /\b(?:module\.exports\b|exports\.[\w$]+\s*=|exports\[|require\.main\b)|[(,]\s*exports\s*[,)]/;

/** A `.js` module without ESM syntax that uses its CommonJS `module` / `exports`. */
function looksCommonJs(source: string): boolean {
  if (!CJS_USAGE.test(source) || source.includes("import.meta")) return false;
  try {
    return !hasModuleSyntax(source, "js");
  } catch {
    return false;
  }
}

/** CommonJS modules `loadCommonJs` is evaluating, by path. */
const evaluating = new Map<string, { exports: unknown }>();

/** What `loadCommonJs` made of each module, and of which source (see there). */
const evaluated = new Map<string, { source: string; result: OnLoadResult }>();

/** The `module` of the main module, when it is CommonJS: `require.main` everywhere. */
let mainModule: object | undefined;

/** The main module's path, or undefined when there is none. */
function mainPath(): string | undefined {
  try {
    return Bun.main || undefined;
  } catch {
    return undefined;
  }
}

/** The parameter `import(` calls of a CommonJS module are routed through (see `loadCommonJs`). */
const CJS_IMPORT = "__buno_import";

/**
 * Plugin-supplied source is always ESM, so a CommonJS `.js` module outside
 * node_modules is evaluated here and handed over as an object module.
 * `default` is the `module.exports` value, as for a native CommonJS import,
 * and the `"module.exports"` export makes a `require()` of the module return
 * that value itself (a function, a class) rather than a namespace object.
 *
 * As natively: `this` is `module.exports`, a `require()` cycle sees the
 * exports assigned so far, `require.main` is the main module's `module`
 * (so `require.main === module` holds in it), a leading `#!` line is
 * allowed, and `import()` resolves from the module's own directory (written
 * in the function below it would resolve from this file) and loads the type
 * its options ask for. The named exports are the own enumerable properties
 * of `module.exports`, an object or a function.
 *
 * A module is evaluated once per load of the module graph. Bun asks for it
 * again when a `require()` reaches it before the result of loading it as an
 * import has been registered, which only happens while another CommonJS
 * module is being evaluated here: that request gets the first result.
 * Outside of that, a second request means Bun dropped the module (a hot
 * reload, a deleted `require.cache` entry), and it is evaluated anew.
 *
 * Undefined when `source` does not compile as a function body (top-level
 * `await`: an ES module whose text merely mentions `module.exports`).
 */
function loadCommonJs(path: string, source: string, asType: NativeTypeSpecifier): OnLoadResult | undefined {
  const known = evaluated.get(path);
  if (known) {
    if (evaluating.size > 0 && known.source === source) return known.result;
    evaluated.clear();
  }
  const dir = dirname(path);
  // A `#!` line is only allowed at the start of a file, never of a function body.
  const text = source.startsWith("#!") ? `//${source.slice(2)}` : source;
  let body = "";
  let last = 0;
  for (const call of findDynamicImportCalls(text)) {
    const newlines = text.slice(call.start, call.end).split("\n").length - 1;
    body += `${text.slice(last, call.start)}${CJS_IMPORT}(${"\n".repeat(newlines)}`;
    last = call.end;
  }
  body += text.slice(last);
  let fn: (this: unknown, ...args: unknown[]) => void;
  try {
    fn = new Function("exports", "require", "module", "__filename", "__dirname", CJS_IMPORT, body) as typeof fn;
  } catch {
    return undefined;
  }

  const module = { exports: {} as unknown, id: path, filename: path, loaded: false, require: undefined as unknown };
  if (path === mainPath()) mainModule = module;
  const native = createRequire(path);
  const require = Object.assign(
    (id: string): unknown => {
      let pending: { exports: unknown } | undefined;
      try {
        pending = evaluating.get(native.resolve(id));
      } catch {
        // Not found: native(id) below reports it.
      }
      return pending ? pending.exports : native(id);
    },
    {
      resolve: native.resolve,
      cache: native.cache,
      extensions: native.extensions,
      main: mainModule ?? native.main,
    },
  );
  module.require = require;
  const dynamicImport = (specifier: unknown, options?: ImportCallOptions): Promise<unknown> => {
    const spec = String(specifier);
    let target = spec;
    try {
      const resolved = Bun.resolveSync(spec, dir);
      target = asType(resolved, spec, path, typeAttribute(options)) ?? resolved;
    } catch {
      // import() below reports it.
    }
    return import(target, options);
  };

  evaluating.set(path, module);
  try {
    fn.call(module.exports, module.exports, require, module, path, dir, dynamicImport);
  } finally {
    evaluating.delete(path);
  }
  module.loaded = true;
  const e = module.exports;
  const props = (typeof e === "object" || typeof e === "function") && e !== null ? (e as Record<string, unknown>) : {};
  // As natively: only a transpiled ES module (`__esModule`) has a default export of its own.
  const ownDefault = Boolean(props.__esModule) && "default" in props;
  const result: OnLoadResult = {
    exports: { ...props, default: ownDefault ? props.default : e, "module.exports": e },
    loader: "object",
  };
  evaluated.set(path, { source, result });
  return result;
}

/**
 * Plugin options from `BUNO_DENO_CONFIG`, `BUNO_IMPORTS_CACHE_DIR`,
 * `BUNO_PACKAGE_CACHE_DIR`, `BUNO_REMOTE_CACHE_DIR` and `BUNO_ALLOW_REMOTE`
 * (`1`/`true`/`yes`/`on`, `0`/`false`/`no`/`off` (no remote modules), or
 * `cache-only`; anything else is an error). Unset, remote modules are fetched
 * and missing packages installed, as in Deno.
 */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): DenoImportsOptions {
  const options: DenoImportsOptions = {};
  const config = env.BUNO_DENO_CONFIG;
  if (config) options.config = config === "none" ? false : config;
  if (env.BUNO_IMPORTS_CACHE_DIR) options.cacheDir = env.BUNO_IMPORTS_CACHE_DIR;
  if (env.BUNO_PACKAGE_CACHE_DIR) options.packageCacheDir = env.BUNO_PACKAGE_CACHE_DIR;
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
