/**
 * `buno sync`: keep a Deno project's Bun-side configuration in step with its
 * deno.json / deno.jsonc workspace.
 *
 * - bunfig.toml: `[install.scopes] "@jsr" = "https://npm.jsr.io"` when any
 *   jsr package is needed (a minimal edit; other content is kept).
 * - package.json (root): `dependencies` from the `npm:` / `jsr:` import-map
 *   entries, named by the import-map key when it is a valid package name
 *   (`"cel-js": "npm:@marcbachmann/cel-js@7.6.1"`,
 *   `"@std/assert": "npm:@jsr/std__assert@^1.0.19"`, `"zod": "^4.6.7"`);
 *   subpath-only keys (`react/jsx-runtime`) collapse into the base package.
 *   Entries of `scopes` count too (a version that conflicts with an
 *   unscoped one is a warning: one package.json holds one version).
 *   `workspaces` lists the members that have a package.json, and each is a
 *   `"<name>": "workspace:*"` dependency, named as that package.json names
 *   the member.
 * - Member package.json files (`members`): name, version, `"type": "module"`,
 *   `exports`, and the member's own import-map dependencies. Without
 *   `members`, member dependencies are merged into the root package.json.
 * - tsconfig.json (`tsconfig`): `compilerOptions.paths` for local import-map
 *   targets and workspace member exports (relative to `baseUrl` when one is
 *   set), and `jsx` / `jsxImportSource` / `jsxFactory` /
 *   `jsxFragmentFactory` from the root compilerOptions.
 *
 * Existing files keep their unrelated fields, key order and indentation, and
 * a file whose content would not change is left byte for byte. A rewritten
 * tsconfig.json loses its comments (a warning says so). Dependencies are
 * added or updated, never removed (sync cannot tell which ones it added).
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBunfigScope } from "./bunfig.ts";
import { type DenoConfigFile, discoverWorkspace, loadWorkspace } from "./config.ts";
import { isRecord, jsonEqual, jsonIndent, readTextIfExists, runBun, stableJson, writeFileAtomic } from "./files.ts";
import { parseJsonc } from "./jsonc.ts";
import { scanExtensionGraph } from "./scan.ts";
import { npmInstallTarget, type PackageSpecifier, parsePackageSpecifier } from "./specifiers.ts";

export interface SyncOptions {
  /** Where deno.json discovery starts (the workspace root is found from here). Default `process.cwd()`. */
  root?: string;
  /** An explicit deno.json / deno.jsonc (relative to `root`). */
  config?: string;
  /** Also write each workspace member's package.json. */
  members?: boolean;
  /** Also write the root tsconfig.json's `paths` and JSX options. */
  tsconfig?: boolean;
  /** Entry files whose inline `npm:` / `jsr:` imports become dependencies too (relative to the working directory). */
  scan?: string[];
  /** Compute the changes but write nothing (`changed` lists the drifted files). */
  check?: boolean;
  /** Like `check`; the CLI prints a diff. */
  dryRun?: boolean;
  /** Run `bun install` in the project root after writing. */
  install?: boolean;
  /** The bun executable for `install`. Default `process.execPath`. */
  bunPath?: string;
  /** Extra environment for `bun install`. */
  env?: Record<string, string | undefined>;
}

export interface SyncFile {
  /** Absolute path. */
  path: string;
  /** Current content, or undefined when the file does not exist. */
  before: string | undefined;
  /** Content after sync. */
  after: string;
  changed: boolean;
}

export interface SyncResult {
  /** The project (workspace root) directory. */
  rootDir: string;
  /** The root deno.json / deno.jsonc. */
  config: string;
  /** Every file sync manages for these options. */
  files: SyncFile[];
  /** Paths whose content changes (written unless `check` / `dryRun`). */
  changed: string[];
  written: boolean;
  installed: boolean;
  /** Conflicting dependency versions and other notes. */
  warnings: string[];
}

const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
const VALID_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/;

/** True for a name `package.json` accepts as a (new) dependency name. */
export function isValidPackageName(name: string): boolean {
  return name.length <= 214 && VALID_NAME.test(name);
}

function depValue(p: PackageSpecifier, name: string): string {
  return p.kind === "npm" && p.name === name ? (p.version ?? "latest") : npmInstallTarget(p);
}

/**
 * The package.json dependency for an import-map entry with an `npm:` /
 * `jsr:` target, or undefined for other targets. Named by the key when it
 * is a valid package name; a subpath key collapses into its base package.
 */
export function importMapDependency(key: string, target: string): { name: string; value: string } | undefined {
  const p = parsePackageSpecifier(target);
  if (!p) return undefined;
  const k = key.endsWith("/") ? key.slice(0, -1) : key;
  let name = p.name;
  if (p.subpath === "" && isValidPackageName(k)) name = k;
  else if (p.subpath !== "" && k.endsWith(p.subpath) && isValidPackageName(k.slice(0, -p.subpath.length))) {
    name = k.slice(0, -p.subpath.length);
  }
  return { name, value: depValue({ ...p, subpath: "" }, name) };
}

class DepSet {
  readonly deps = new Map<string, string>();
  constructor(private readonly warnings: string[]) {}
  add(name: string, value: string, source: string): void {
    const had = this.deps.get(name);
    if (had === undefined) this.deps.set(name, value);
    else if (!sameDep(had, value, name)) {
      this.warnings.push(`${source}: "${name}" wants ${value}, keeping ${had}`);
    }
  }
  hasJsr(): boolean {
    return [...this.deps.values()].some((v) => v.startsWith("npm:@jsr/"));
  }
}

/** `npm:zod@^4` and `^4` are the same dependency of `zod`. */
function sameDep(a: string, b: string, name: string): boolean {
  const norm = (v: string) => (v.startsWith(`npm:${name}@`) ? v.slice(name.length + 5) : v);
  return norm(a) === norm(b);
}

function readJsonFile(
  path: string,
  jsonc: boolean,
): { text: string | undefined; value: Record<string, unknown> | undefined } {
  const text = readTextIfExists(path);
  if (text === undefined) return { text, value: undefined };
  let value: unknown;
  try {
    value = jsonc ? parseJsonc(text) : JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  if (!isRecord(value)) throw new Error(`${path}: expected a JSON object`);
  return { text, value };
}

/** False for JSONC that `JSON.stringify` cannot round-trip: comments, trailing commas. */
function isStrictJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function rawConfig(cfg: DenoConfigFile): Record<string, unknown> {
  const v = parseJsonc(readFileSync(cfg.path, "utf8"));
  return isRecord(v) ? v : {};
}

function posixRelative(from: string, to: string): string {
  const r = relative(from, to).replaceAll("\\", "/");
  return r === "" ? "." : r;
}

function dotRelative(from: string, to: string): string {
  const r = posixRelative(from, to);
  return r === "." ? "./" : r.startsWith("../") ? r : `./${r}`;
}

function isLocalTarget(t: string): boolean {
  return t.startsWith("./") || t.startsWith("../") || t.startsWith("/") || t.startsWith("file:") || isAbsolute(t);
}

/** Adds or updates `deps` in whichever dependency section already lists each name (else `dependencies`). */
function applyDeps(pkg: Record<string, unknown>, deps: Map<string, string>): void {
  const added: [string, string][] = [];
  for (const [name, value] of deps) {
    const section = DEP_SECTIONS.find((s) => isRecord(pkg[s]) && Object.hasOwn(pkg[s] as object, name));
    if (section) {
      const rec = pkg[section] as Record<string, unknown>;
      if (typeof rec[name] !== "string" || !sameDep(rec[name] as string, value, name)) rec[name] = value;
    } else {
      added.push([name, value]);
    }
  }
  if (added.length === 0) return;
  const current = isRecord(pkg.dependencies) ? pkg.dependencies : {};
  const keys = Object.keys(current);
  const sorted = keys.every((k, i) => i === 0 || keys[i - 1]! <= k);
  const merged: Record<string, unknown> = { ...current };
  for (const [n, v] of added) merged[n] = v;
  if (!sorted) {
    pkg.dependencies = merged;
    return;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(merged).sort()) out[k] = merged[k];
  pkg.dependencies = out;
}

/** Sets `key` on `obj` (in place, so an existing key keeps its position). */
function set(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (!jsonEqual(obj[key], value)) obj[key] = value;
}

const JSX: Record<string, string> = {
  react: "react",
  "react-jsx": "react-jsx",
  "react-jsxdev": "react-jsxdev",
  precompile: "react-jsx",
};

interface Member {
  cfg: DenoConfigFile;
  raw: Record<string, unknown>;
  /** The deno.json name (or the directory name). */
  name: string;
  /** The name Bun knows the member by: its package.json's `name` (written by `members`), if any. */
  packageName: string | undefined;
  rel: string;
  pkgPath: string;
  hasPackage: boolean;
}

/** Computes (and unless `check` / `dryRun`, writes) the synced files. See the module comment. */
export async function syncProject(options: SyncOptions = {}): Promise<SyncResult> {
  const start = resolve(options.root ?? process.cwd());
  const configPath = options.config ? resolve(start, options.config) : discoverWorkspace(start)?.root.path;
  if (!configPath) throw new Error(`No deno.json or deno.jsonc found at or above ${start}`);
  const ws = loadWorkspace(configPath);
  const rootDir = ws.root.dir;
  const rootRaw = rawConfig(ws.root);
  const warnings: string[] = [];
  const files: SyncFile[] = [];

  const members: Member[] = ws.members.map((cfg) => {
    const pkgPath = join(cfg.dir, "package.json");
    const name = cfg.name ?? basename(cfg.dir);
    // --members writes the deno.json name; otherwise Bun knows the member by its own package.json name.
    let packageName: string | undefined = name;
    if (!options.members && existsSync(pkgPath)) {
      const own = readJsonFile(pkgPath, false).value?.name;
      packageName = typeof own === "string" && own !== "" ? own : undefined;
    }
    return {
      cfg,
      raw: rawConfig(cfg),
      name,
      packageName,
      rel: posixRelative(rootDir, cfg.dir),
      pkgPath,
      hasPackage: !!options.members || existsSync(pkgPath),
    };
  });
  const memberNames = new Set(members.map((m) => m.name));
  for (const m of members) {
    if (!m.hasPackage) {
      warnings.push(`${m.rel} has no package.json, so it is not listed in workspaces (use --members to write one)`);
    } else if (m.packageName === undefined) {
      warnings.push(
        `${m.rel}/package.json has no "name", so the root cannot depend on it (add one, or use --members)`,
      );
    } else if (m.packageName !== m.name) {
      warnings.push(
        `${m.rel}/package.json names the member "${m.packageName}" but its deno.json says "${m.name}"; ` +
          `Bun resolves "${m.packageName}" (use --members to rewrite it)`,
      );
    }
  }

  const addMap = (deps: DepSet, map: Record<string, string>, source: string) => {
    for (const [key, target] of Object.entries(map)) {
      const p = parsePackageSpecifier(target);
      if (p?.kind === "jsr" && memberNames.has(p.name)) continue;
      const dep = importMapDependency(key, target);
      if (dep) deps.add(dep.name, dep.value, source);
    }
  };
  /** `imports`, then every scope's entries (so an unscoped version wins a conflict). */
  const addImports = (deps: DepSet, cfg: DenoConfigFile) => {
    addMap(deps, cfg.imports, cfg.path);
    for (const [scope, map] of Object.entries(cfg.scopes)) addMap(deps, map, `${cfg.path} (scope "${scope}")`);
  };

  // Root dependencies.
  const rootDeps = new DepSet(warnings);
  addImports(rootDeps, ws.root);
  if (!options.members) { for (const m of members) addImports(rootDeps, m.cfg); }
  if (options.scan && options.scan.length > 0) {
    const graph = scanExtensionGraph(options.scan, { config: configPath });
    for (const pkg of graph.packages) {
      if (!graph.inline.includes(pkg.key)) continue;
      rootDeps.add(pkg.package.name, depValue(pkg.package, pkg.package.name), pkg.importer);
    }
  }
  for (const m of members) {
    if (m.hasPackage && m.packageName !== undefined) rootDeps.add(m.packageName, "workspace:*", m.cfg.path);
  }
  let needsJsr = rootDeps.hasJsr();

  /** A changed file is written with the indentation it had; true when it changes. */
  const addJson = (path: string, before: string | undefined, original: unknown, next: unknown): boolean => {
    const after = original !== undefined && jsonEqual(original, next) ? before! : stableJson(next, jsonIndent(before));
    files.push({ path, before, after, changed: after !== before });
    return after !== before;
  };

  // Member package.json files.
  if (options.members) {
    for (const m of members) {
      const deps = new DepSet(warnings);
      addImports(deps, m.cfg);
      needsJsr ||= deps.hasJsr();
      const { text, value } = readJsonFile(m.pkgPath, false);
      const pkg: Record<string, unknown> = value ? structuredClone(value) : {};
      set(pkg, "name", m.name);
      if (typeof m.raw.version === "string") set(pkg, "version", m.raw.version);
      set(pkg, "type", "module");
      if (typeof m.raw.exports === "string" || isRecord(m.raw.exports)) set(pkg, "exports", m.raw.exports);
      applyDeps(pkg, deps.deps);
      addJson(m.pkgPath, text, value, pkg);
    }
  }

  // Root package.json.
  {
    const path = join(rootDir, "package.json");
    const { text, value } = readJsonFile(path, false);
    let pkg: Record<string, unknown>;
    if (value) pkg = structuredClone(value);
    else {
      pkg = {};
      if (ws.root.name && isValidPackageName(ws.root.name)) pkg.name = ws.root.name;
      if (typeof rootRaw.version === "string") pkg.version = rootRaw.version;
      pkg.private = true;
      pkg.type = "module";
    }
    const wanted = members.filter((m) => m.hasPackage).map((m) => m.rel);
    if (wanted.length > 0) {
      const holder = isRecord(pkg.workspaces) ? pkg.workspaces : undefined;
      const current = holder ? holder.packages : pkg.workspaces;
      const list = Array.isArray(current) ? current.filter((e): e is string => typeof e === "string") : [];
      // A negated pattern (`!packages/legacy`) only excludes: it matches every other path, and covers none.
      const covered = (rel: string) =>
        list.some((e) =>
          !e.startsWith("!") &&
          (e.replace(/^\.\//, "").replace(/\/$/, "") === rel || new Bun.Glob(e.replace(/^\.\//, "")).match(rel))
        );
      const missing = wanted.filter((r) => !covered(r));
      if (missing.length > 0 || current === undefined) {
        const next = [...(Array.isArray(current) ? current : []), ...missing];
        if (holder) holder.packages = next;
        else pkg.workspaces = next;
      }
    }
    applyDeps(pkg, rootDeps.deps);
    addJson(path, text, value, pkg);
  }

  // bunfig.toml.
  {
    const path = join(rootDir, "bunfig.toml");
    const before = readTextIfExists(path);
    if (needsJsr || before !== undefined) {
      const after = needsJsr ? ensureBunfigScope(before) : before!;
      files.push({ path, before, after, changed: after !== before });
    }
  }

  // tsconfig.json.
  if (options.tsconfig) {
    const path = join(rootDir, "tsconfig.json");
    const { text, value } = readJsonFile(path, true);
    const ts: Record<string, unknown> = value ? structuredClone(value) : {};
    if (!isRecord(ts.compilerOptions)) {
      ts.compilerOptions = value ? {} : {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        noEmit: true,
        strict: true,
        skipLibCheck: true,
      };
    }
    const co = ts.compilerOptions as Record<string, unknown>;
    const paths: Record<string, unknown> = isRecord(co.paths) ? { ...co.paths } : {};
    // TypeScript and Bun resolve `paths` against `baseUrl` when it is set.
    const pathsBase = typeof co.baseUrl === "string" ? resolve(rootDir, co.baseUrl) : rootDir;
    for (const [key, target] of Object.entries(ws.root.imports)) {
      if (!isLocalTarget(target)) continue;
      const abs = target.startsWith("file:") ? fileURLToPath(target) : resolve(ws.root.importMapDir, target);
      let rel = dotRelative(pathsBase, abs);
      if (target.endsWith("/") && !rel.endsWith("/")) rel += "/";
      if (key.endsWith("/") && target.endsWith("/")) paths[`${key}*`] = [`${rel}*`];
      else paths[key] = [rel];
    }
    for (const m of members) {
      for (const [sub, target] of Object.entries(m.cfg.exports)) {
        const spec = sub === "." ? m.name : `${m.name}${sub.slice(1)}`;
        paths[spec] = [dotRelative(pathsBase, resolve(m.cfg.dir, target))];
      }
    }
    if (Object.keys(paths).length > 0) set(co, "paths", paths);
    const denoCo = isRecord(rootRaw.compilerOptions) ? rootRaw.compilerOptions : {};
    if (typeof denoCo.jsx === "string" && JSX[denoCo.jsx]) set(co, "jsx", JSX[denoCo.jsx]);
    for (const k of ["jsxImportSource", "jsxFactory", "jsxFragmentFactory"]) {
      if (typeof denoCo[k] === "string") set(co, k, denoCo[k]);
    }
    if (addJson(path, text, value, ts) && text !== undefined && !isStrictJson(text)) {
      warnings.push(`${path}: its comments and trailing commas are not kept when sync rewrites it`);
    }
  }

  const changed = files.filter((f) => f.changed).map((f) => f.path);
  const write = !options.check && !options.dryRun;
  if (write) { for (const f of files) if (f.changed) writeFileAtomic(f.path, f.after); }
  let installed = false;
  if (write && options.install) {
    const r = await runBun(["install", "--no-progress"], rootDir, { bunPath: options.bunPath, env: options.env });
    if (r.code !== 0) {
      throw new Error(`bun install failed in ${rootDir} (exit ${r.code}):\n${(r.stderr || r.stdout).trim()}`);
    }
    installed = true;
  }
  return { rootDir, config: ws.root.path, files, changed, written: write && changed.length > 0, installed, warnings };
}

/** A small line diff (`-` / `+` lines with two lines of context) for `--dry-run`. */
export function lineDiff(before: string | undefined, after: string): string {
  const lines = (t: string) => (t.endsWith("\n") ? t.slice(0, -1) : t).split("\n");
  const a = before === undefined ? [] : lines(before);
  const b = lines(after);
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: [" " | "-" | "+", string][] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push([" ", a[i]!]);
      i++;
      j++;
    } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push(["-", a[i++]!]);
    else ops.push(["+", b[j++]!]);
  }
  const keep = ops.map((_, k) => ops.slice(Math.max(0, k - 2), k + 3).some(([op]) => op !== " "));
  const out: string[] = [];
  let skipped = false;
  ops.forEach(([op, line], k) => {
    if (keep[k]) {
      out.push(`${op} ${line}`);
      skipped = false;
    } else if (!skipped) {
      out.push("  …");
      skipped = true;
    }
  });
  return out.join("\n");
}
