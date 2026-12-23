/**
 * The Deno import resolver behind the `buno/imports` plugin. Pure (no Bun
 * plugin state): given a specifier and the absolute path of the importing
 * module it returns the file Bun should load, or undefined to leave the
 * specifier to Bun.
 *
 * Rules, in order:
 * 1. `external` entries (`Bun.build({ external })` rules: exact, the
 *    package root of a subpath, or a `*` wildcard) come back as
 *    `{ path: specifier, external: true }`.
 * 2. Relative and absolute paths, `node:`, `bun:`, `file:` and `data:` are
 *    left alone, unless the importer is a cached remote module: then
 *    relative and absolute paths become URLs relative to its URL (see
 *    `RemoteModuleHandler`), and `file:` is an error, as in Deno. So are
 *    modules under `node_modules` (Deno applies import maps only to local
 *    modules). `http(s):` specifiers go to the remote handler, and are an
 *    error when remote modules are disabled; an `https:` module may not
 *    import an `http:` one.
 * 3. Import maps: the most specific matching scope for the importer (root
 *    `scopes`, each member's `scopes`, and each member's `imports`, which
 *    act as a scope over the member directory), then the root `imports`.
 *    Exact keys beat trailing-slash prefixes; the longest prefix wins. As in
 *    Deno, an `npm:` / `jsr:` entry `"k": "npm:x@1"` also acts as the prefix
 *    entry `"k/": "npm:x@1/"` unless `"k/"` is mapped explicitly.
 * 4. Workspace members: `<member name>[/<export>]` → the member's `exports`.
 * 5. Inline `npm:` / `jsr:` specifiers (also the targets of 3 and 4): the
 *    alias map entry for `canonicalKey()` resolved from `<cacheDir>`, else
 *    the bare package (`name`, and for jsr `@jsr/scope__name`) from the
 *    importer's directory, the config directory, the root, and the cache
 *    directory. An alias whose package is also installed under its own name
 *    at the same version resolves to that copy, so the extension and the
 *    packages that depend on it (peer dependencies) share one instance.
 *    Only directories with a `node_modules` above them are searched, so
 *    Bun's auto-install never fetches a package behind the cache's back.
 * 6. With `installMissing`, a package rule 5 does not find is installed into
 *    `<cacheDir>` (without one, the per-user `packageCacheDir`, searched
 *    last, also with `allowRemote: "cache-only"`) and resolved again, as
 *    Deno installs a package the first time an import reaches it: a
 *    generated module's imports, a computed dynamic import. Only
 *    `resolveAsync` / `resolveMaybeAsync` install; after a failed install,
 *    the next import of the package tries again.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DenoConfigFile,
  type DenoWorkspace,
  discoverWorkspace,
  loadWorkspace,
  type SpecifierMap,
} from "./config.ts";
import { createRemoteCache, defaultPackageCacheDir } from "./remote.ts";
import {
  canonicalKey,
  externalMatcher,
  installName,
  jsrNpmName,
  type PackageSpecifier,
  parsePackageSpecifier,
} from "./specifiers.ts";
import { installedUndici, UNDICI } from "./undici.ts";

export interface DenoImportsOptions {
  /**
   * Where deno.json / deno.jsonc discovery starts (walking up). Default
   * `process.cwd()`; under Bun.build, when `config` is also unset, the first
   * entry point's directory.
   */
  root?: string;
  /** An explicit deno.json / deno.jsonc path (relative to `root`), or false for no config. */
  config?: string | false;
  /**
   * Bun.build only: specifiers kept as written and marked external, with
   * `Bun.build({ external })`'s rules: an entry matches exactly, as the root
   * of a subpath (`zod` covers `zod/v4`), or as a `*` wildcard (`npm:zod*`).
   * `Bun.build({ external })` entries are honored the same way.
   */
  external?: string[];
  /** Directory holding the installer's `package.json`, `node_modules` and `buno-aliases.json` (relative to `root`). */
  cacheDir?: string;
  /** Alias map (`canonicalKey` → alias package name). Default: `<cacheDir>/buno-aliases.json`. */
  aliases?: Record<string, string>;
  /**
   * Remote module cache directory for http(s) imports (relative to `root`).
   * Default: a per-user cache directory (`defaultRemoteCacheDir()`, like
   * DENO_DIR). Ignored when `allowRemote` is false.
   */
  remoteCacheDir?: string;
  /**
   * Whether http(s) imports are supported: true fetches cache misses,
   * `"cache-only"` serves only cached modules (a miss is an error), false
   * turns them off. Default true, as in Deno.
   */
  allowRemote?: boolean | "cache-only";
  /** Remote fetch timeout per request. Default 30 000 ms. */
  fetchTimeoutMs?: number;
  /**
   * Install an `npm:` / `jsr:` package that is not prepared when an import
   * reaches it (`resolveAsync` / `resolveMaybeAsync` only), as Deno does,
   * then resolve the import again. Default false; the runtime plugin turns
   * it on when `allowRemote` fetches (the default).
   */
  installMissing?: boolean;
  /**
   * Where `installMissing` installs when there is no `cacheDir` (relative to
   * `root`); searched after every other place. Default: a per-user cache
   * directory (`defaultPackageCacheDir()`, like DENO_DIR's npm cache).
   */
  packageCacheDir?: string;
}

/**
 * Hook for http(s) module support. With a handler installed the resolver
 * turns `https://…` specifiers (and import-map targets) into
 * `resolveUrl(url)`'s local file, and resolves relative imports inside a
 * cached remote module (`urlForPath(importer)` → its URL) against that URL.
 */
export interface RemoteModuleHandler {
  /** Local file for `url`; undefined leaves the specifier to Bun. May be async. */
  resolveUrl(url: string, importer: string | undefined): string | undefined | Promise<string | undefined>;
  /** The URL a cached remote module was fetched from, or undefined for a local file. */
  urlForPath(path: string): string | undefined;
}

export interface DenoResolverOptions extends DenoImportsOptions {
  /**
   * The remote module handler. Default: a `RemoteModuleCache` built from
   * `remoteCacheDir` / `allowRemote` / `fetchTimeoutMs`, or none when remote
   * modules are turned off (`allowRemote: false`).
   */
  remote?: RemoteModuleHandler;
  /**
   * Installs packages for `installMissing` into the cache directory `dir`
   * and returns its whole alias map. Default: `installPackages()`
   * (install.ts), loaded on first use.
   */
  installer?: PackageInstaller;
}

/** See `DenoResolverOptions.installer`. */
export type PackageInstaller = (packages: PackageSpecifier[], dir: string) => Promise<Record<string, string>>;

export interface DenoResolution {
  /** Absolute file path, or the specifier itself when `external`. */
  path: string;
  /**
   * The import stays as `path` in the output: an `external` entry, or a
   * builtin (`node:fs`) an import map pointed at.
   */
  external: boolean;
}

export interface DenoResolver {
  /** Directory discovery started from (also the base for importer-less lookups). */
  readonly rootDir: string;
  /** The loaded workspace (root config + members), if any config was found. */
  readonly workspace: DenoWorkspace | undefined;
  readonly cacheDir: string | undefined;
  /** The current alias map (reloaded when `<cacheDir>/buno-aliases.json` changes). */
  aliases(): Readonly<Record<string, string>>;
  /** True when `specifier` matches an `external` entry. */
  isExternal(specifier: string): boolean;
  /**
   * Resolves `specifier` imported from `importer` (an absolute path; omit
   * for an entry point). Undefined leaves it to Bun. Throws when a mapped
   * or `npm:`/`jsr:` specifier cannot be resolved, or when a remote handler
   * answers asynchronously (use `resolveAsync`).
   */
  resolve(specifier: string, importer?: string): DenoResolution | undefined;
  /** `resolve`, awaiting an asynchronous remote handler. */
  resolveAsync(specifier: string, importer?: string): Promise<DenoResolution | undefined>;
  /**
   * Synchronous unless the remote handler answers with a promise. The
   * runtime plugin uses this so its onLoad stays synchronous whenever it
   * can (an async onLoad breaks `require()` of the module).
   */
  resolveMaybeAsync(specifier: string, importer?: string): MaybePromise<DenoResolution | undefined>;
  /**
   * The `npm:` / `jsr:` package `specifier` names (subpath included), inline
   * or through an import map, without resolving it: what an installer needs
   * for the imports of a remote module. Undefined for anything else,
   * including `jsr:` names of workspace members.
   */
  packageFor(specifier: string, importer?: string): PackageSpecifier | undefined;
  /**
   * The import-map target `specifier` maps to when imported from `importer`
   * (the most specific scope, then the root imports), without resolving it.
   * Undefined when no entry applies, including for path-like specifiers and
   * importers under node_modules, which Deno does not map.
   */
  importMapTarget(specifier: string, importer?: string): string | undefined;
}

export type MaybePromise<T> = T | Promise<T>;

export class DenoResolveError extends Error {
  override name = "DenoResolveError";
}

/** An `npm:` / `jsr:` package that is not installed anywhere the resolver looks. */
class MissingPackageError extends DenoResolveError {
  constructor(message: string, readonly pkg: PackageSpecifier) {
    super(message);
  }
}

/** How `run` treats a missing package: install it, report that only an async call would, or report that the install did not help. */
type InstallMode = "install" | "sync" | "retry";

/** A cache directory's `buno-aliases.json`, re-read when it changes (or after `invalidate()`). */
interface AliasReader {
  read(): Readonly<Record<string, string>>;
  invalidate(): void;
}

function aliasReader(dir: string): AliasReader {
  const file = resolve(dir, ALIAS_MANIFEST);
  let map: Record<string, string> = {};
  let stamp = "";
  return {
    read() {
      let now = "";
      try {
        const st = statSync(file);
        now = `${st.mtimeMs}:${st.size}`;
      } catch {
        now = "";
      }
      if (now !== stamp) {
        stamp = now;
        map = {};
        if (now) {
          const parsed = JSON.parse(readFileSync(file, "utf8")) as { aliases?: unknown };
          const a = parsed.aliases;
          if (typeof a === "object" && a !== null) {
            for (const [k, v] of Object.entries(a)) if (typeof v === "string") map[k] = v;
          }
        }
      }
      return map;
    },
    invalidate() {
      stamp = "?";
    },
  };
}

/** `installPackages()`, imported when first needed: most processes never install. */
const defaultInstaller: PackageInstaller = async (packages, dir) =>
  (await import("./install.ts")).installPackages(packages, { cacheDir: dir }).then((r) => r.aliases);

interface CompiledMap {
  exact: Map<string, string>;
  /**
   * Trailing-slash keys, longest first, including Deno's expansion of each
   * `npm:` / `jsr:` entry (`"@std/path": "jsr:@std/path@1"` also maps
   * `"@std/path/": "jsr:@std/path@1/"`). The flag marks explicit keys.
   */
  prefixes: [string, string, boolean][];
  /** Relative targets resolve against this directory. */
  baseDir: string;
  /** Config file the map came from (for messages). */
  source: string;
}

interface Scope {
  /** Normalized importer prefix (ends in `/` for a directory scope). */
  prefix: string;
  map: CompiledMap;
}

/** A remote URL to hand to the remote handler; `mapped` when an import map produced it. */
interface UrlOutcome {
  url: string;
  mapped: boolean;
}
type Outcome = DenoResolution | UrlOutcome | undefined;

const ALIAS_MANIFEST = "buno-aliases.json";
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const REMOTE = /^https?:\/\//i;

/**
 * Deno's prefix entries for `map`: its trailing-slash keys plus `"k/"` for
 * each `npm:` / `jsr:` entry `"k"` (target + "/") that has no explicit
 * `"k/"`, longest key first. Shared with the scanner so both agree.
 */
export function importMapPrefixes(map: SpecifierMap): [string, string, boolean][] {
  const prefixes: [string, string, boolean][] = [];
  for (const [k, v] of Object.entries(map)) {
    if (k.endsWith("/")) prefixes.push([k, v, true]);
    else if (!Object.hasOwn(map, `${k}/`) && parsePackageSpecifier(v)) {
      prefixes.push([`${k}/`, v.endsWith("/") ? v : `${v}/`, false]);
    }
  }
  return prefixes.sort((a, b) => b[0].length - a[0].length);
}

function compileMap(map: SpecifierMap, baseDir: string, source: string): CompiledMap {
  return { exact: new Map(Object.entries(map)), prefixes: importMapPrefixes(map), baseDir, source };
}

function matchMap(map: CompiledMap, spec: string): string | undefined {
  const hit = map.exact.get(spec);
  if (hit !== undefined) return hit;
  for (const [key, target, explicit] of map.prefixes) {
    if (!spec.startsWith(key)) continue;
    if (explicit && !target.endsWith("/")) {
      throw new DenoResolveError(
        `${map.source}: import map key "${key}" ends with "/" but its target "${target}" does not`,
      );
    }
    return target + spec.slice(key.length);
  }
  return undefined;
}

/** Forward-slash absolute path (or URL) used for prefix comparisons. */
function toId(pathOrUrl: string): string {
  if (REMOTE.test(pathOrUrl)) return pathOrUrl;
  if (pathOrUrl.startsWith("file:")) return toId(fileURLToPath(pathOrUrl));
  return resolve(pathOrUrl).replaceAll("\\", "/");
}

function scopePrefix(key: string, baseDir: string): string {
  if (REMOTE.test(key)) return key;
  const abs = toId(key.startsWith("file:") ? key : resolve(baseDir, key));
  return key.endsWith("/") && !abs.endsWith("/") ? `${abs}/` : abs;
}

function isPathLike(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || spec === "." || spec === ".." ||
    isAbsolute(spec);
}

/** Depth of the outermost `node_modules` in `p`: a longer prefix is closer to the importer. */
function nodeModulesDepth(p: string): number {
  const i = p.replaceAll("\\", "/").indexOf("/node_modules/");
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}

/**
 * True when `file` belongs to package `p`: the nearest package.json above it
 * with a `name` names it (for jsr, its `@jsr/scope__name`, so an unrelated
 * npm package that happens to be called `@scope/name` never stands in for a
 * JSR package). Works through symlinked (isolated) installs, whose resolved
 * paths are real paths.
 */
function isPackageFile(file: string, p: PackageSpecifier): boolean {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    let name: unknown;
    try {
      name = (JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as { name?: unknown }).name;
    } catch {
      continue;
    }
    if (typeof name === "string") return name === installName(p);
  }
  return false;
}

/** `name` and `version` of the package.json in `dir`, if any. */
function readManifest(dir: string): { name?: unknown; version?: unknown } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  } catch {
    return undefined;
  }
}

/** True when `dir` or one of its ancestors has a node_modules directory. */
function underNodeModulesTree(dir: string): boolean {
  for (let d = dir;; d = dirname(d)) {
    if (existsSync(join(d, "node_modules"))) return true;
    if (dirname(d) === d) return false;
  }
}

const IN_NODE_MODULES = /[\\/]node_modules[\\/]/;

/**
 * `Bun.resolveSync(request, from)`, or undefined. Only from directories
 * with a node_modules above them: anywhere else Bun auto-installs the
 * package from the registry (latest version, network access), which would
 * hide a missing alias and ignore the version and `allowRemote: "cache-only"`.
 * `packageOnly` also rejects hits outside node_modules (Bun's global install
 * cache, tsconfig paths). `undici` is the installed package, for which Bun has
 * a module of its own.
 */
function tryResolveSync(request: string, from: string, packageOnly = false): string | undefined {
  if (request === UNDICI) return installedUndici(from);
  if (!underNodeModulesTree(from)) return undefined;
  let hit: string;
  try {
    hit = Bun.resolveSync(request, from);
  } catch {
    return undefined;
  }
  return packageOnly && !IN_NODE_MODULES.test(hit) ? undefined : hit;
}

export function createDenoResolver(options: DenoResolverOptions = {}): DenoResolver {
  const rootDir = resolve(options.root ?? process.cwd());
  let workspace: DenoWorkspace | undefined;
  if (options.config === false) workspace = undefined;
  else if (typeof options.config === "string") workspace = loadWorkspace(resolve(rootDir, options.config));
  else workspace = discoverWorkspace(rootDir);

  const cacheDir = options.cacheDir === undefined ? undefined : resolve(rootDir, options.cacheDir);
  const remote = options.remote ?? createRemoteCache(options, rootDir);
  const isExternal = externalMatcher(options.external ?? []);
  const configDir = workspace?.root.dir;

  // Import-map scopes, most specific first; then the root's top-level imports.
  const scopes: Scope[] = [];
  let topLevel: CompiledMap | undefined;
  /** Name-addressable configs: members first, then a named root. */
  const named: DenoConfigFile[] = [];
  if (workspace) {
    const { root, members } = workspace;
    const addScopes = (cfg: DenoConfigFile) => {
      for (const [key, map] of Object.entries(cfg.scopes)) {
        scopes.push({ prefix: scopePrefix(key, cfg.importMapDir), map: compileMap(map, cfg.importMapDir, cfg.path) });
      }
    };
    topLevel = compileMap(root.imports, root.importMapDir, root.path);
    addScopes(root);
    for (const m of members) {
      scopes.push({ prefix: `${toId(m.dir)}/`, map: compileMap(m.imports, m.importMapDir, m.path) });
      addScopes(m);
      if (m.name) named.push(m);
    }
    if (root.name && Object.keys(root.exports).length > 0) named.push(root);
    scopes.sort((a, b) => b.prefix.length - a.prefix.length);
    named.sort((a, b) => b.name!.length - a.name!.length);
  }

  // On-demand installs (rule 6) go to the cache directory, else to a per-user
  // one that is searched only after everything else.
  const installMissing = options.installMissing === true;
  const installDir = cacheDir ??
    (options.packageCacheDir === undefined ? defaultPackageCacheDir() : resolve(rootDir, options.packageCacheDir));
  // Offline (`allowRemote: "cache-only"`) still finds what an earlier run installed there.
  const fallbackDir = !cacheDir && (installMissing || options.allowRemote === "cache-only") ? installDir : undefined;
  const fallbackAliases = fallbackDir ? aliasReader(fallbackDir) : undefined;

  // Alias map: explicit (plus what was installed on demand), or the installer's
  // manifest (re-read when it changes).
  const manifest = cacheDir ? aliasReader(cacheDir) : undefined;
  let installedAliases: Record<string, string> = {};
  let explicitAliases = options.aliases;
  const aliases = (): Readonly<Record<string, string>> => explicitAliases ?? manifest?.read() ?? {};

  function workspaceExport(name: string, subpath: string, spec: string): string | undefined {
    for (const cfg of named) {
      if (cfg.name !== name) continue;
      const key = subpath === "" ? "." : `.${subpath}`;
      const target = cfg.exports[key];
      if (target === undefined) {
        throw new DenoResolveError(
          `Cannot resolve "${spec}": workspace member ${name} (${cfg.path}) has no export "${key}"`,
        );
      }
      return resolve(cfg.dir, target);
    }
    return undefined;
  }

  /** `<member name>` or `<member name>/<sub>` → the member's export file. */
  function resolveWorkspaceName(spec: string): string | undefined {
    for (const cfg of named) {
      const name = cfg.name!;
      if (spec === name) return workspaceExport(name, "", spec);
      if (spec.startsWith(`${name}/`)) return workspaceExport(name, spec.slice(name.length), spec);
    }
    return undefined;
  }

  function searchDirs(importerDir: string): string[] {
    const dirs = [importerDir];
    for (const d of [configDir, rootDir, cacheDir]) if (d && !dirs.includes(d)) dirs.push(d);
    return dirs;
  }

  /**
   * `p` through its alias, else as a bare package from `searchDirs()`. `key`
   * (the import-map key, when bare) is also tried, if the package installed
   * under that name is `p`: `buno sync` installs an entry such as
   * `"cel-js": "npm:@marcbachmann/cel-js@7"` as node_modules/cel-js.
   */
  function resolvePackage(p: PackageSpecifier, spec: string, importerDir: string, key?: string): string {
    if (p.kind === "jsr") {
      const ws = workspaceExport(p.name, p.subpath, spec);
      if (ws) return ws;
    }
    const tried: string[] = [];
    const alias = aliases()[canonicalKey(p)];
    if (alias && cacheDir) {
      const shared = sharedCopy(alias, installName(p), cacheDir);
      const hit = (shared ? tryResolveSync(shared + p.subpath, cacheDir, true) : undefined) ??
        tryResolveSync(alias + p.subpath, cacheDir, true);
      if (hit) return hit;
      tried.push(`${alias + p.subpath} from ${cacheDir}`);
    }
    // [request, whether the hit must be checked to be `p`]: a jsr name or an
    // import-map key may name some other package in node_modules.
    const requests: [string, boolean][] = p.kind === "npm"
      ? [[p.name + p.subpath, false]]
      : [[p.name + p.subpath, true], [jsrNpmName(p.name) + p.subpath, false]];
    // The key stands for the same file only when it carries the target's subpath
    // (`"foo": "npm:foo@1/sub"` is foo/sub, never the root of a package installed as "foo").
    if (key !== undefined && key.endsWith(p.subpath) && !requests.some(([r]) => r === key)) requests.push([key, true]);
    for (const dir of searchDirs(importerDir)) {
      let best: string | undefined;
      for (const [request, check] of requests) {
        let hit = tryResolveSync(request, dir, true);
        if (hit && check && !isPackageFile(hit, p)) hit = undefined;
        // Prefer the package installed closest to `dir` (either jsr spelling).
        if (hit && (best === undefined || nodeModulesDepth(hit) > nodeModulesDepth(best))) best = hit;
      }
      if (best) return best;
      tried.push(`${requests.map(([r]) => r).join(" | ")} from ${dir}`);
    }
    const fallback = fallbackDir ? fallbackAliases!.read()[canonicalKey(p)] : undefined;
    if (fallback) {
      const shared = sharedCopy(fallback, installName(p), fallbackDir!);
      const hit = (shared ? tryResolveSync(shared + p.subpath, fallbackDir!, true) : undefined) ??
        tryResolveSync(fallback + p.subpath, fallbackDir!, true);
      if (hit) return hit;
      tried.push(`${fallback + p.subpath} from ${fallbackDir}`);
    }
    const message = `Cannot resolve "${spec}" (tried ${tried.join("; ")})`;
    // The package is there, only the subpath is not: installing it again would not help.
    if (p.subpath !== "" && packagePresent(p, spec, importerDir, key)) throw new DenoResolveError(message);
    throw new MissingPackageError(message, p);
  }

  /**
   * Whether `p`'s package is installed where `resolvePackage` looks: its root
   * resolves, or (a package that exports only subpaths) its package.json is
   * there, under its alias or its own name.
   */
  function packagePresent(p: PackageSpecifier, spec: string, importerDir: string, key?: string): boolean {
    try {
      resolvePackage({ ...p, subpath: "" }, spec, importerDir, key);
      return true;
    } catch {
      // No root export, or not installed: look for the package itself.
    }
    const name = installName(p);
    const alias = aliases()[canonicalKey(p)];
    if (alias && cacheDir && readManifest(join(cacheDir, "node_modules", alias)) !== undefined) return true;
    const fallback = fallbackDir ? fallbackAliases!.read()[canonicalKey(p)] : undefined;
    if (fallback && readManifest(join(fallbackDir!, "node_modules", fallback)) !== undefined) return true;
    for (const dir of searchDirs(importerDir)) {
      for (let d = dir;; d = dirname(d)) {
        for (const n of new Set([name, p.name, ...(key === undefined ? [] : [key])])) {
          if (readManifest(join(d, "node_modules", n))?.name === name) return true;
        }
        if (dirname(d) === d) break;
      }
    }
    return false;
  }

  /**
   * `name` when `<cacheDir>/node_modules/<name>` holds the same package and
   * version as the alias: the copy that other packages' own imports (peer
   * dependencies such as react for react-dom) resolve to, so the extension
   * shares their instance, as Deno dedupes it.
   */
  function sharedCopy(alias: string, name: string, dir: string): string | undefined {
    const a = readManifest(join(dir, "node_modules", alias));
    if (a?.name !== name || typeof a.version !== "string") return undefined;
    const b = readManifest(join(dir, "node_modules", name));
    return b?.name === name && b.version === a.version ? name : undefined;
  }

  /** An import-map (or workspace) target → outcome. */
  function resolveTarget(target: string, spec: string, map: CompiledMap, importerDir: string): Outcome {
    if (target.startsWith("npm:") || target.startsWith("jsr:")) {
      const p = parsePackageSpecifier(target);
      if (!p) throw new DenoResolveError(`${map.source}: "${spec}" maps to an invalid specifier "${target}"`);
      const bareKey = !SCHEME.test(spec) && !isPathLike(spec) ? spec : undefined;
      return { path: resolvePackage(p, target, importerDir, bareKey), external: false };
    }
    if (REMOTE.test(target)) return { url: target, mapped: true };
    if (target.startsWith("file:")) return { path: fileURLToPath(target), external: false };
    if (isPathLike(target)) return { path: resolve(map.baseDir, target), external: false };
    const installed = target === UNDICI
      ? searchDirs(importerDir).map((dir) => installedUndici(dir)).find((file) => file !== undefined)
      : undefined;
    if (installed !== undefined) return { path: installed, external: false };
    if (isBuiltin(target) || target.startsWith("bun:")) return { path: target, external: true };
    if (SCHEME.test(target)) return { path: target, external: true };
    // A bare target: a workspace member, else a package from node_modules.
    const ws = resolveWorkspaceName(target);
    if (ws) return { path: ws, external: false };
    for (const dir of searchDirs(importerDir)) {
      const hit = tryResolveSync(target, dir);
      if (hit) return { path: hit, external: false };
    }
    throw new DenoResolveError(`Cannot resolve "${spec}": ${map.source} maps it to "${target}", which was not found`);
  }

  /** The import-map entry for `spec` seen from `importerId`: scopes, most specific first, then the root imports. */
  function lookupMap(spec: string, importerId: string): { target: string; map: CompiledMap } | undefined {
    for (const scope of scopes) {
      if (!(importerId === scope.prefix || (scope.prefix.endsWith("/") && importerId.startsWith(scope.prefix)))) {
        continue;
      }
      const target = matchMap(scope.map, spec);
      if (target !== undefined) return { target, map: scope.map };
    }
    const target = topLevel ? matchMap(topLevel, spec) : undefined;
    return target === undefined ? undefined : { target, map: topLevel! };
  }

  interface Lookup {
    /** The specifier to look up: as written, or the URL a relative import in a remote module stands for. */
    spec: string;
    importerUrl: string | undefined;
    importerId: string;
    importerDir: string;
  }

  /** Settles specifiers no import map can apply to (`{ settled }`), else prepares the lookup. */
  function prepare(specifier: string, importer: string | undefined): { settled: Outcome } | Lookup {
    if (isExternal(specifier)) return { settled: { path: specifier, external: true } };
    const importerUrl = importer ? remote?.urlForPath(importer) : undefined;
    let spec = specifier;
    if (isPathLike(spec)) {
      if (!importerUrl) return { settled: undefined };
      // Relative imports inside a cached remote module are relative to its
      // URL, and import-map URL keys still apply to the result, as in Deno.
      spec = new URL(spec, importerUrl).href;
    }
    const remoteSpecifier = REMOTE.test(spec);
    // Other schemes (node:, bun:, data:, …) are Bun's; npm:, jsr: and http(s):
    // specifiers can still be remapped by an import map, and so can file: in
    // a remote module (where it is otherwise an error).
    if (
      SCHEME.test(spec) && !remoteSpecifier && !spec.startsWith("npm:") && !spec.startsWith("jsr:") &&
      !(importerUrl && spec.startsWith("file:"))
    ) {
      return { settled: undefined };
    }
    const importerId = importerUrl ?? (importer ? toId(importer) : `${toId(rootDir)}/`);
    if (!importerUrl && importerId.includes("/node_modules/")) {
      return { settled: remoteSpecifier ? { url: spec, mapped: false } : undefined };
    }
    return { spec, importerUrl, importerId, importerDir: importer ? dirname(importer) : rootDir };
  }

  function core(specifier: string, importer: string | undefined): Outcome {
    const l = prepare(specifier, importer);
    if ("settled" in l) return l.settled;
    const { spec, importerUrl, importerDir } = l;

    const mapped = lookupMap(spec, l.importerId);
    if (mapped) return resolveTarget(mapped.target, spec, mapped.map, importerDir);

    if (REMOTE.test(spec)) return { url: spec, mapped: false };
    if (spec.startsWith("file:")) {
      // Only reachable from a remote module (see prepare()).
      throw new DenoResolveError(
        `Cannot resolve "${specifier}" imported from ${importerUrl}: remote modules are not allowed to import ` +
          `local modules`,
      );
    }
    const ws = resolveWorkspaceName(spec);
    if (ws) return { path: ws, external: false };
    const p = parsePackageSpecifier(spec);
    if (p) return { path: resolvePackage(p, spec, importerDir), external: false };
    if (importerUrl && !isBuiltin(spec)) {
      // Deno resolves a bare specifier in a remote module only through an import map.
      throw new DenoResolveError(
        `Cannot resolve "${specifier}" imported from ${importerUrl}: a bare specifier in a remote module needs ` +
          `an import map entry`,
      );
    }
    return undefined;
  }

  function packageFor(specifier: string, importer?: string): PackageSpecifier | undefined {
    const l = prepare(specifier, importer);
    if ("settled" in l) return undefined;
    const p = parsePackageSpecifier(lookupMap(l.spec, l.importerId)?.target ?? l.spec);
    if (!p || (p.kind === "jsr" && named.some((cfg) => cfg.name === p.name))) return undefined;
    return p;
  }

  function importMapTarget(specifier: string, importer?: string): string | undefined {
    const l = prepare(specifier, importer);
    return "settled" in l ? undefined : lookupMap(l.spec, l.importerId)?.target;
  }

  function remoteUnavailable(o: UrlOutcome, specifier: string): never {
    const what = o.mapped ? `"${specifier}": it maps to the remote URL ${o.url}, and` : `"${specifier}":`;
    throw new DenoResolveError(
      `Cannot resolve ${what} remote imports are turned off (allowRemote: false; ` +
        `for the @swamp-club/buno/imports preload, BUNO_ALLOW_REMOTE=0)`,
    );
  }

  const installer = options.installer ?? defaultInstaller;
  /** On-demand installs by package (`canonicalKey`, no subpath): in flight or done; a failure is forgotten once its waiters have it. */
  const installs = new Map<string, Promise<void>>();
  /** Packages asked for in this tick, installed together. */
  let batch: Map<string, PackageSpecifier> | undefined;
  /** The current batch's install: the error of each package that failed. */
  let batchDone: Promise<Map<string, unknown>> | undefined;

  async function installNow(packages: PackageSpecifier[]): Promise<void> {
    const installed = await installer(packages, installDir);
    if (installDir === cacheDir) manifest?.invalidate();
    else fallbackAliases?.invalidate();
    if (options.aliases && installDir === cacheDir) {
      installedAliases = { ...installedAliases, ...installed };
      explicitAliases = { ...installedAliases, ...options.aliases };
    }
  }

  /**
   * Installs `p` into `installDir`, with the other packages missing in this
   * tick (one module's imports). When that fails, each is installed alone,
   * so one package that does not exist fails only its own imports.
   */
  function installPackage(p: PackageSpecifier): Promise<void> {
    const pkg = { ...p, subpath: "" };
    const key = canonicalKey(pkg);
    const known = installs.get(key);
    if (known) return known;
    if (!batch) {
      const packages = batch = new Map<string, PackageSpecifier>();
      batchDone = Promise.resolve().then(async () => {
        batch = undefined;
        const failures = new Map<string, unknown>();
        try {
          await installNow([...packages.values()]);
        } catch (e) {
          if (packages.size === 1) failures.set([...packages.keys()][0]!, e);
          else {
            for (const [k, one] of packages) {
              try {
                await installNow([one]);
              } catch (e1) {
                failures.set(k, e1);
              }
            }
          }
        }
        return failures;
      });
    }
    batch.set(key, pkg);
    const done = batchDone!.then((failures) => {
      if (failures.has(key)) throw failures.get(key);
    });
    done.catch(() => {
      // Each caller reports it. Forget a failure, so the next import tries again
      // (as Deno does); the imports waiting now have all seen it.
      if (installs.get(key) === done) installs.delete(key);
    });
    installs.set(key, done);
    return done;
  }

  /** `e` (a package found nowhere) for a resolution in `mode`: an install and a second try, or an error. */
  function missing(
    e: MissingPackageError,
    specifier: string,
    importer: string | undefined,
    mode: InstallMode,
  ): MaybePromise<DenoResolution | undefined> {
    const key = canonicalKey({ ...e.pkg, subpath: "" });
    if (!installMissing) {
      const allow = options.allowRemote;
      if (allow === false || allow === "cache-only") {
        throw new DenoResolveError(
          `${e.message}: it is not prepared, and on-demand install is off (allowRemote: ${JSON.stringify(allow)}; ` +
            `for the @swamp-club/buno/imports preload, BUNO_ALLOW_REMOTE=${allow === false ? "0" : "cache-only"}). ` +
            `Prepare it with buno prepare or prepareExtensionDeps()`,
        );
      }
      throw e;
    }
    if (mode === "sync") throw new DenoResolveError(`${e.message}; resolveAsync() installs ${key}`);
    if (mode === "retry") {
      throw new DenoResolveError(`${e.message}: ${key} was installed into ${installDir}, but it still does not resolve`);
    }
    return installPackage(e.pkg).then(
      () => run(specifier, importer, "retry"),
      (err: unknown) => {
        throw new DenoResolveError(
          `Cannot resolve "${specifier}": installing ${key} into ${installDir} failed: ` +
            `${(err as Error | undefined)?.message ?? String(err)}`,
        );
      },
    );
  }

  function run(
    specifier: string,
    importer: string | undefined,
    mode: InstallMode,
  ): MaybePromise<DenoResolution | undefined> {
    let o: Outcome;
    try {
      o = core(specifier, importer);
    } catch (e) {
      if (e instanceof MissingPackageError) return missing(e, specifier, importer, mode);
      throw e;
    }
    if (!o || "path" in o) return o;
    if (!remote) return remoteUnavailable(o, specifier);
    const importerUrl = importer ? remote.urlForPath(importer) : undefined;
    if (importerUrl && /^https:/i.test(importerUrl) && /^http:/i.test(o.url)) {
      throw new DenoResolveError(
        `Cannot resolve "${specifier}" imported from ${importerUrl}: modules imported via https are not allowed ` +
          `to import http modules (${o.url})`,
      );
    }
    const r = remote.resolveUrl(o.url, importer);
    const done = (file: string | undefined) => (file === undefined ? undefined : { path: file, external: false });
    return r instanceof Promise ? r.then(done) : done(r);
  }

  return {
    rootDir,
    workspace,
    cacheDir,
    aliases,
    isExternal,
    resolve(specifier, importer) {
      const r = run(specifier, importer, "sync");
      if (r instanceof Promise) {
        throw new DenoResolveError(`"${specifier}" needs an asynchronous remote fetch; use resolveAsync()`);
      }
      return r;
    },
    resolveMaybeAsync: (specifier, importer) => run(specifier, importer, "install"),
    resolveAsync: async (specifier, importer) => await run(specifier, importer, "install"),
    packageFor,
    importMapTarget,
  };
}
