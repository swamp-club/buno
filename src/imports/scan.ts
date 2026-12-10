/**
 * Dependency scanner for Deno extensions: walks the local module graph from
 * one or more entry files and reports the `npm:` / `jsr:` packages and
 * http(s) modules it needs, without resolving or downloading anything.
 *
 * - Local imports are followed exactly as written (Deno requires the file
 *   extension): relative and absolute paths, `file:` URLs, workspace member
 *   names, and import-map entries whose target is a local file.
 * - Inline `npm:` / `jsr:` specifiers are collected from static imports,
 *   re-exports, dynamic `import("…")` with a literal, and `require("…")`
 *   (Bun.Transpiler#scanImports; type-only imports are skipped, as at
 *   runtime).
 * - Bare specifiers go through the nearest deno.json / deno.jsonc import
 *   map (scopes, member imports, then root imports), and the `npm:` /
 *   `jsr:` / http(s) targets the graph actually uses are collected. As in
 *   Deno, an entry like `"@std/path": "jsr:@std/path@1"` also maps
 *   `@std/path/posix` (the same prefix rules as the resolver). Workspace
 *   member names apply to bare specifiers no import map entry covers.
 * - In `.tsx` / `.jsx` modules with JSX, the automatic runtime Deno imports
 *   for the config's `compilerOptions` (`jsx`: `react-jsx`, `precompile`,
 *   `react-jsxdev`; `jsxImportSource`, default `react`) is collected, in
 *   place of the runtime Bun's transpiler would inject.
 * - Specifiers matched by `external` (`Bun.build({ external })` rules, as in
 *   the plugin) are skipped before any mapping.
 * - A local script a module imports only as something else
 *   (`import src from "./worker.ts" with { type: "text" }`) is data: it is
 *   neither parsed nor followed. Packages and http(s) modules imported that
 *   way are still collected.
 * - A local `.wasm` file imported without a `type` is a WebAssembly module,
 *   as in Deno and the plugin: the modules its import section names are
 *   followed like the imports of a script (relative ones against its
 *   directory, bare ones through the import map).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DenoConfigFile,
  type DenoWorkspace,
  discoverWorkspace,
  loadWorkspace,
  type SpecifierMap,
} from "./config.ts";
import { compileWasmFile, wasmImportModules } from "./files.ts";
import { importMapPrefixes } from "./resolver.ts";
import { importTypeAttributes, loaderFor, NON_SCRIPT_TYPES, scanImportedSpecifiers } from "./rewrite.ts";
import { canonicalKey, externalMatcher, type PackageSpecifier, parsePackageSpecifier } from "./specifiers.ts";

export interface ScanOptions {
  /**
   * Where deno.json / deno.jsonc discovery starts (walking up). By default
   * each entry discovers its own nearest config from its directory.
   */
  root?: string;
  /** An explicit deno.json / deno.jsonc (relative to `root` or the working directory), or false for none. */
  config?: string | false;
  /** Specifiers to skip, as in the plugin (`Bun.build({ external })` rules: exact, its subpaths, or a `*` wildcard). */
  external?: string[];
  /**
   * npm package names the host supplies (`zod`): an `npm:` specifier naming
   * one, written inline or as an import-map target, is neither installed nor
   * reported.
   */
  provided?: string[];
}

/** A dependency the graph needs, with where it was first seen. */
export interface ScannedPackage {
  /** `canonicalKey()` of the package (no subpath): the alias-map key. */
  key: string;
  /** The specifier as the installer sees it (subpath dropped). */
  package: PackageSpecifier;
  /** `inline` (written in the source) or `import-map` (the target of a config entry). */
  via: "inline" | "import-map";
  /** The first module that imports it. */
  importer: string;
}

export interface ExtensionGraph {
  /** Local modules visited (absolute paths), entries first. */
  files: string[];
  /** Every `npm:` / `jsr:` package needed, by canonical key, sorted. */
  specifiers: string[];
  /** The canonical keys written inline in source (a subset of `specifiers`), sorted. */
  inline: string[];
  /** Details per canonical key, in `specifiers` order. */
  packages: ScannedPackage[];
  /** http(s) modules imported (directly or through an import map), sorted. Not fetched. */
  remote: string[];
  /** Bare specifiers no config maps (left to node_modules), sorted. */
  bare: string[];
  /** Local imports whose file does not exist. */
  missing: { specifier: string; importer: string }[];
  /** The deno.json / deno.jsonc files consulted (root configs and members), sorted. */
  configs: string[];
}

interface MapLayer {
  /** Importer prefix (`/abs/dir/`, an exact file, or a URL); undefined for the root imports. */
  prefix: string | undefined;
  map: SpecifierMap;
  baseDir: string;
}

interface Context {
  workspace: DenoWorkspace | undefined;
  layers: MapLayer[];
  named: DenoConfigFile[];
  key: string;
}

const REMOTE = /^https?:\/\//i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function toId(p: string): string {
  return resolve(p).replaceAll("\\", "/");
}

function isPathLike(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || /^[A-Za-z]:[\\/]/.test(spec);
}

function buildContext(workspace: DenoWorkspace | undefined): Context {
  const layers: MapLayer[] = [];
  const named: DenoConfigFile[] = [];
  if (workspace) {
    const { root, members } = workspace;
    const addScopes = (cfg: DenoConfigFile) => {
      for (const [key, map] of Object.entries(cfg.scopes)) {
        let prefix = REMOTE.test(key)
          ? key
          : toId(key.startsWith("file:") ? fileURLToPath(key) : resolve(cfg.importMapDir, key));
        if (key.endsWith("/") && !prefix.endsWith("/")) prefix += "/";
        layers.push({ prefix, map, baseDir: cfg.importMapDir });
      }
    };
    addScopes(root);
    for (const m of members) {
      layers.push({ prefix: `${toId(m.dir)}/`, map: m.imports, baseDir: m.importMapDir });
      addScopes(m);
      if (m.name) named.push(m);
    }
    if (root.name && Object.keys(root.exports).length > 0) named.push(root);
    layers.sort((a, b) => b.prefix!.length - a.prefix!.length);
    layers.push({ prefix: undefined, map: root.imports, baseDir: root.importMapDir });
    named.sort((a, b) => b.name!.length - a.name!.length);
  }
  return { workspace, layers, named, key: workspace?.root.path ?? "" };
}

const prefixCache = new WeakMap<SpecifierMap, [string, string, boolean][]>();

/**
 * Import-map lookup, as in the resolver: exact key, then the longest prefix
 * key, where Deno's implicit `"k/"` entries for `npm:` / `jsr:` targets
 * compete with explicit trailing-slash keys.
 */
function matchMap(map: SpecifierMap, spec: string): string | undefined {
  const exact = Object.hasOwn(map, spec) ? map[spec] : undefined;
  if (exact !== undefined) return exact;
  let prefixes = prefixCache.get(map);
  if (!prefixes) prefixCache.set(map, prefixes = importMapPrefixes(map));
  for (const [k, v, explicit] of prefixes) {
    // An explicit "k/" key with a target lacking "/" is invalid (the resolver reports it).
    if (spec.startsWith(k) && (!explicit || v.endsWith("/"))) return v + spec.slice(k.length);
  }
  return undefined;
}

/**
 * The JSX runtime module Deno imports for `cfg`'s compilerOptions
 * (`<jsxImportSource>/jsx-runtime`), or undefined for the classic `react`
 * transform (Deno's default), which imports nothing.
 */
function jsxRuntime(cfg: DenoConfigFile | undefined): string | undefined {
  const mode = cfg?.jsx?.jsx;
  const source = cfg?.jsx?.jsxImportSource ?? "react";
  if (mode === "react-jsx" || mode === "precompile") return `${source}/jsx-runtime`;
  if (mode === "react-jsxdev") return `${source}/jsx-dev-runtime`;
  return undefined;
}

/** The imports Bun's transpiler reports for any module with JSX (whatever the source imports). */
const BUN_JSX_IMPORTS = new Set(["react", "react/jsx-runtime", "react/jsx-dev-runtime"]);

const WASM_FILE = /\.wasm$/i;

/** A script, or a `.wasm` file (a module when imported without a `type`). */
function moduleFile(path: string): boolean {
  if (loaderFor(path) === undefined && !WASM_FILE.test(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Walks the local module graph from `entries` and lists the `npm:` / `jsr:`
 * packages and http(s) modules it imports. See the module comment for the rules.
 */
export function scanExtensionGraph(entries: string | string[], options: ScanOptions = {}): ExtensionGraph {
  const list = (Array.isArray(entries) ? entries : [entries]).map((e) =>
    e.startsWith("file:") ? fileURLToPath(e) : resolve(e)
  );
  const isExternal = externalMatcher(options.external ?? []);
  const provided = new Set(options.provided ?? []);
  const base = resolve(options.root ?? process.cwd());

  const contexts = new Map<string, Context>();
  const contextFor = (ws: DenoWorkspace | undefined): Context => {
    const key = ws?.root.path ?? "";
    let ctx = contexts.get(key);
    if (!ctx) contexts.set(key, ctx = buildContext(ws));
    return ctx;
  };
  let fixed: Context | undefined;
  if (options.config === false) fixed = contextFor(undefined);
  else if (typeof options.config === "string") fixed = contextFor(loadWorkspace(resolve(base, options.config)));
  else if (options.root !== undefined) fixed = contextFor(discoverWorkspace(base));

  const files: string[] = [];
  const seen = new Set<string>();
  const packages = new Map<string, ScannedPackage>();
  const inline = new Set<string>();
  const remote = new Set<string>();
  const bare = new Set<string>();
  const missing: { specifier: string; importer: string }[] = [];
  const queue: [string, Context][] = [];

  /**
   * True while the import being handled asks for something other than a
   * script (`with { type: "text" }`): a local file it names is data, which is
   * neither parsed nor followed.
   */
  let data = false;
  /**
   * True while the import being handled has any `type` attribute: a `.wasm`
   * file is a module only when imported without one, as in the plugin.
   */
  let typed = false;

  const enqueue = (file: string, ctx: Context, specifier: string, importer: string) => {
    if (data || !moduleFile(file) || (typed && WASM_FILE.test(file))) {
      if (!existsSync(file)) missing.push({ specifier, importer });
      return;
    }
    const id = `${ctx.key}\0${file}`;
    if (seen.has(id)) return;
    seen.add(id);
    if (!files.includes(file)) files.push(file);
    queue.push([file, ctx]);
  };

  const addPackage = (p: PackageSpecifier, via: ScannedPackage["via"], importer: string, ctx: Context) => {
    // A jsr: name that is a workspace member is local source, as in the resolver.
    if (p.kind === "jsr") {
      const member = ctx.named.find((c) => c.name === p.name);
      if (member) {
        const target = member.exports[p.subpath === "" ? "." : `.${p.subpath}`];
        if (target !== undefined) enqueue(resolve(member.dir, target), ctx, `jsr:${p.name}${p.subpath}`, importer);
        else missing.push({ specifier: `jsr:${p.name}${p.subpath}`, importer });
        return;
      }
    }
    if (p.kind === "npm" && provided.has(p.name)) return;
    const pkg = { ...p, subpath: "" };
    const key = canonicalKey(pkg);
    if (via === "inline") inline.add(key);
    if (!packages.has(key)) packages.set(key, { key, package: pkg, via, importer });
  };

  /** `<member name>[/<export>]` → enqueues the member's export; true when it was a member name. */
  const workspaceName = (spec: string, ctx: Context, importer: string): boolean => {
    for (const cfg of ctx.named) {
      const name = cfg.name!;
      if (spec !== name && !spec.startsWith(`${name}/`)) continue;
      const target = cfg.exports[spec === name ? "." : `.${spec.slice(name.length)}`];
      if (target !== undefined) enqueue(resolve(cfg.dir, target), ctx, spec, importer);
      else missing.push({ specifier: spec, importer });
      return true;
    }
    return false;
  };

  const handleTarget = (target: string, spec: string, baseDir: string, importer: string, ctx: Context) => {
    const p = parsePackageSpecifier(target);
    if (p) addPackage(p, "import-map", importer, ctx);
    else if (REMOTE.test(target)) remote.add(target);
    else if (target.startsWith("file:")) enqueue(fileURLToPath(target), ctx, spec, importer);
    else if (isPathLike(target)) enqueue(resolve(baseDir, target), ctx, spec, importer);
    else if (SCHEME.test(target) || isBuiltin(target)) return;
    else if (!workspaceName(target, ctx, importer)) bare.add(target);
  };

  const handle = (spec: string, importer: string, ctx: Context) => {
    if (isExternal(spec)) return;
    if (isPathLike(spec) || spec.startsWith("file:")) {
      const clean = spec.replace(/[?#].*$/, "");
      const file = clean.startsWith("file:") ? fileURLToPath(clean) : resolve(dirname(importer), clean);
      enqueue(file, ctx, spec, importer);
      return;
    }
    const isRemote = REMOTE.test(spec);
    const isPackage = spec.startsWith("npm:") || spec.startsWith("jsr:");
    if (SCHEME.test(spec) && !isRemote && !isPackage) return; // node:, bun:, data:, …
    const importerId = toId(importer);
    for (const layer of ctx.layers) {
      if (
        layer.prefix !== undefined &&
        !(importerId === layer.prefix || (layer.prefix.endsWith("/") && importerId.startsWith(layer.prefix)))
      ) continue;
      const target = matchMap(layer.map, spec);
      if (target !== undefined) {
        handleTarget(target, spec, layer.baseDir, importer, ctx);
        return;
      }
    }
    if (isRemote) {
      remote.add(spec);
      return;
    }
    if (workspaceName(spec, ctx, importer)) return;
    const p = parsePackageSpecifier(spec);
    if (p) addPackage(p, "inline", importer, ctx);
    else if (!isBuiltin(spec)) bare.add(spec);
  };

  /**
   * Bun reports the JSX runtime its own transpiler would inject; Deno
   * imports the one its config names instead. A Bun JSX import that the
   * source does not write itself is replaced (dropped for the classic
   * transform).
   */
  const denoJsxImports = (specs: Set<string>, source: string, file: string, ctx: Context): Set<string> => {
    const injected = [...specs].filter((s) =>
      BUN_JSX_IMPORTS.has(s) && !source.includes(`"${s}"`) && !source.includes(`'${s}'`)
    );
    if (injected.length === 0) return specs;
    const out = new Set([...specs].filter((s) => !injected.includes(s)));
    // The member owning the file can set its own compilerOptions; else the root's apply.
    const id = toId(file);
    const member = ctx.workspace?.members.find((m) => id.startsWith(`${toId(m.dir)}/`) && m.jsx?.jsx !== undefined);
    const runtime = jsxRuntime(member ?? ctx.workspace?.root);
    if (runtime) out.add(runtime);
    return out;
  };

  for (const entry of list) {
    const ctx = fixed ?? contextFor(discoverWorkspace(dirname(entry)));
    if (!moduleFile(entry) || WASM_FILE.test(entry)) {
      throw new Error(`scanExtensionGraph: entry ${entry} is not a script file`);
    }
    enqueue(entry, ctx, entry, entry);
  }
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [file, ctx] = next;
    if (WASM_FILE.test(file)) {
      let module: WebAssembly.Module;
      try {
        module = compileWasmFile(file);
      } catch (e) {
        throw new Error(`scanExtensionGraph: ${(e as Error).message}`);
      }
      for (const spec of wasmImportModules(module)) handle(spec, file, ctx);
      continue;
    }
    let specs: Set<string>;
    const source = readFileSync(file, "utf8");
    const loader = loaderFor(file)!;
    try {
      specs = scanImportedSpecifiers(source, loader);
    } catch (e) {
      throw new Error(`scanExtensionGraph: cannot parse ${file}: ${(e as Error).message}`);
    }
    const jsx = loader === "tsx" || loader === "jsx";
    if (jsx) specs = denoJsxImports(specs, source, file, ctx);
    const types = importTypeAttributes(source, { jsx });
    for (const spec of specs) {
      const type = types.get(spec);
      data = NON_SCRIPT_TYPES.has(type ?? "");
      typed = type !== undefined;
      handle(spec, file, ctx);
    }
    data = false;
    typed = false;
  }

  const configs = new Set<string>();
  for (const ctx of contexts.values()) {
    if (!ctx.workspace) continue;
    configs.add(ctx.workspace.root.path);
    for (const m of ctx.workspace.members) configs.add(m.path);
  }
  const specifiers = [...packages.keys()].sort();
  return {
    files,
    specifiers,
    inline: [...inline].sort(),
    packages: specifiers.map((k) => packages.get(k)!),
    remote: [...remote].sort(),
    bare: [...bare].sort(),
    missing,
    configs: [...configs].sort(),
  };
}
