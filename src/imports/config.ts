/**
 * `deno.json` / `deno.jsonc` discovery and loading: `imports`, `scopes`,
 * `importMap`, `name`, `exports`, and `workspace` members.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseJsonc } from "./jsonc.ts";

export type SpecifierMap = Record<string, string>;

export interface DenoConfigFile {
  /** Absolute path of the deno.json / deno.jsonc. */
  path: string;
  /** Its directory. */
  dir: string;
  /** `name` (workspace members are imported by it). */
  name: string | undefined;
  /** `exports`, normalized to a map: `"./mod.ts"` → `{ ".": "./mod.ts" }`. */
  exports: SpecifierMap;
  /** `imports` (from the config itself, or from the file `importMap` names). */
  imports: SpecifierMap;
  /** `scopes`, keyed as written. */
  scopes: Record<string, SpecifierMap>;
  /** Directory that `imports`/`scopes` targets and scope keys are relative to. */
  importMapDir: string;
  /** Workspace member directories (absolute), from `workspace`. */
  workspace: string[];
  /** `compilerOptions.jsx` / `jsxImportSource`, when set (strings only). */
  jsx?: { jsx?: string; jsxImportSource?: string };
}

export interface DenoWorkspace {
  /** The root config: the one whose `workspace` lists the members (or the only config). */
  root: DenoConfigFile;
  /** Member configs (a member directory without deno.json/deno.jsonc is skipped). */
  members: DenoConfigFile[];
}

const CONFIG_NAMES = ["deno.json", "deno.jsonc"];

/** deno.json or deno.jsonc in `dir`, if either exists (deno.json first, like Deno). */
export function configInDir(dir: string): string | undefined {
  for (const n of CONFIG_NAMES) {
    const p = join(dir, n);
    if (isFile(p)) return p;
  }
  return undefined;
}

/** The nearest deno.json / deno.jsonc at or above `startDir`. */
export function findDenoConfig(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (;;) {
    const found = configInDir(dir);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringMap(v: unknown, what: string, file: string): SpecifierMap {
  if (v === undefined) return {};
  if (!isRecord(v)) throw new TypeError(`${file}: "${what}" must be an object`);
  const out: SpecifierMap = {};
  for (const [k, t] of Object.entries(v)) {
    if (typeof t !== "string") throw new TypeError(`${file}: "${what}" entry "${k}" must be a string`);
    out[k] = t;
  }
  return out;
}

function scopesMap(v: unknown, file: string): Record<string, SpecifierMap> {
  if (v === undefined) return {};
  if (!isRecord(v)) throw new TypeError(`${file}: "scopes" must be an object`);
  const out: Record<string, SpecifierMap> = {};
  for (const [k, m] of Object.entries(v)) out[k] = stringMap(m, `scopes.${k}`, file);
  return out;
}

/** Reads and normalizes one deno.json / deno.jsonc (which may be a workspace root). */
export function readDenoConfig(path: string): DenoConfigFile {
  const abs = resolve(path);
  const dir = dirname(abs);
  const raw = parseJsonc(readFileSync(abs, "utf8"));
  if (!isRecord(raw)) throw new TypeError(`${abs}: expected a JSON object`);

  let imports = stringMap(raw.imports, "imports", abs);
  let scopes = scopesMap(raw.scopes, abs);
  let importMapDir = dir;
  // `importMap` names a separate import map file, used when the config has
  // no `imports`/`scopes` of its own (Deno rejects having both).
  if (typeof raw.importMap === "string" && raw.imports === undefined && raw.scopes === undefined) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(raw.importMap) || isAbsolute(raw.importMap)) {
      const mapPath = resolve(dir, raw.importMap);
      const map = parseJsonc(readFileSync(mapPath, "utf8"));
      if (!isRecord(map)) throw new TypeError(`${mapPath}: expected a JSON object`);
      imports = stringMap(map.imports, "imports", mapPath);
      scopes = scopesMap(map.scopes, mapPath);
      importMapDir = dirname(mapPath);
    }
  }

  let exports: SpecifierMap = {};
  if (typeof raw.exports === "string") exports = { ".": raw.exports };
  else if (raw.exports !== undefined) exports = stringMap(raw.exports, "exports", abs);

  return {
    path: abs,
    dir,
    name: typeof raw.name === "string" ? raw.name : undefined,
    exports,
    imports,
    scopes,
    importMapDir,
    workspace: workspaceDirs(raw.workspace, dir, abs),
    ...jsxOptions(raw.compilerOptions),
  };
}

function jsxOptions(co: unknown): Pick<DenoConfigFile, "jsx"> {
  if (!isRecord(co)) return {};
  const jsx: NonNullable<DenoConfigFile["jsx"]> = {};
  if (typeof co.jsx === "string") jsx.jsx = co.jsx;
  if (typeof co.jsxImportSource === "string") jsx.jsxImportSource = co.jsxImportSource;
  return Object.keys(jsx).length > 0 ? { jsx } : {};
}

/**
 * `workspace: ["./a", "./packages/*"]` (or the older `{ members: [...] }`)
 * → absolute member directories. A trailing `/*` lists the subdirectories.
 */
function workspaceDirs(v: unknown, dir: string, file: string): string[] {
  const list = isRecord(v) ? v.members : v;
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new TypeError(`${file}: "workspace" must be an array`);
  const out: string[] = [];
  for (const m of list) {
    if (typeof m !== "string") throw new TypeError(`${file}: "workspace" entries must be strings`);
    if (m.endsWith("/*") || m === "*") {
      const base = resolve(dir, m.slice(0, -1) || ".");
      let names: string[] = [];
      try {
        names = readdirSync(base, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort();
      } catch {
        // A missing glob base lists nothing.
      }
      for (const n of names) out.push(join(base, n));
    } else {
      out.push(resolve(dir, m));
    }
  }
  return out;
}

/** Loads a config plus its workspace members. */
export function loadWorkspace(configPath: string): DenoWorkspace {
  const root = readDenoConfig(configPath);
  const members: DenoConfigFile[] = [];
  for (const d of root.workspace) {
    const p = configInDir(d);
    if (p && resolve(p) !== root.path) members.push(readDenoConfig(p));
  }
  return { root, members };
}

/**
 * The workspace for `startDir`: the nearest config, or — when that config
 * is a member of a workspace further up — the enclosing workspace root.
 */
export function discoverWorkspace(startDir: string): DenoWorkspace | undefined {
  const nearest = findDenoConfig(startDir);
  if (!nearest) return undefined;
  const nearestDir = dirname(nearest);
  let dir = dirname(nearestDir);
  for (;;) {
    const candidate = configInDir(dir);
    if (candidate) {
      try {
        const cfg = readDenoConfig(candidate);
        if (cfg.workspace.some((m) => resolve(m) === nearestDir)) return loadWorkspace(candidate);
      } catch {
        // An unreadable ancestor config is not our workspace root.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return loadWorkspace(nearest);
}
