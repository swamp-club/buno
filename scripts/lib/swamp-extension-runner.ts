/**
 * Library behind `scripts/run-swamp-extension.ts`: discovers, bundles (with
 * `Bun.build()` + buno's `createDenoImportsPlugin()`), loads, validates, and
 * runs arbitrary Swamp extensions on Bun without a `deno` binary.
 *
 * The rules follow Swamp's own (src/domain/extensions/*, src/cli/
 * resolve_extension_files.ts, src/domain/models/data_writer.ts); comments
 * name the Swamp behavior each piece mirrors.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { BunPlugin } from "bun";
import * as hostZod from "zod";
import {
  createDenoImportsPlugin,
  createDenoResolver,
  type DenoResolver,
  prefetchRemote,
  type PreparedExtensionDeps,
  prepareExtensionDeps,
} from "../../src/imports/mod.ts";

export type Kind = "model" | "vault" | "datastore" | "report" | "webhook";
export type DiscoveredKind = Kind | "auto";

// ---------------------------------------------------------------------------
// Host Zod injection

/** The Zod major Swamp injects as `globalThis.__swamp_zod`. */
export const HOST_ZOD_MAJOR = 4;

/**
 * npm packages dependency preparation leaves out (`prepareExtensionDeps`
 * `provided`): an `npm:zod` specifier, inline or an import-map target, is
 * never installed. The host Zod plugin supplies compatible ones and rejects
 * the rest explicitly.
 */
export const HOST_PROVIDED_PACKAGES = ["zod"] as const;

const ZOD_SPECIFIER_RE = /^(?:npm:)?zod(?:@([^/]*))?(\/.*)?$/;
const HOST_ZOD_NAMESPACE = "swamp-host-zod";

export interface ZodSpecifier {
  /** The version range as written (`4.6.7`, `^4`, `3`), or undefined when unversioned. */
  range?: string;
  /** The subpath after the package (`/v4/core`), or "" for the root. */
  subpath: string;
  /** The major the range names; undefined when unversioned, `*` or `latest`; NaN when unreadable. */
  major?: number;
  /** True when the range admits some Zod {@link HOST_ZOD_MAJOR} release, which the host's Zod then stands in for. */
  hostCompatible: boolean;
}

/**
 * Whether the npm range admits some `<major>.x.y` release. It is tried at the
 * versions where its bounds can start or end: the major's first and last
 * releases and, for each version the range names in that major, the version
 * itself and its neighbours.
 */
function rangeAdmitsMajor(range: string, major: number): boolean {
  const probes = new Set([`${major}.0.0`, `${major}.999999.999999`]);
  for (const m of range.matchAll(/(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?/g)) {
    if (Number(m[1]) !== major) continue;
    const minor = /^\d+$/.test(m[2] ?? "") ? Number(m[2]) : 0;
    const patch = /^\d+$/.test(m[3] ?? "") ? Number(m[3]) : 0;
    probes.add(`${major}.${minor}.${patch}${m[4] ?? ""}`);
    probes.add(`${major}.${minor}.${patch + 1}`);
    probes.add(`${major}.${minor + 1}.0`);
    if (patch > 0) probes.add(`${major}.${minor}.${patch - 1}`);
    if (minor > 0) probes.add(`${major}.${minor - 1}.999999`);
  }
  return [...probes].some((v) => {
    try {
      return Bun.semver.satisfies(v, range);
    } catch {
      return false;
    }
  });
}

/** Parses a `zod` / `npm:zod@<range>[/subpath]` import specifier; undefined for anything else. */
export function parseZodSpecifier(specifier: string): ZodSpecifier | undefined {
  const m = ZOD_SPECIFIER_RE.exec(specifier);
  if (!m) return undefined;
  const range = m[1] || undefined;
  const subpath = m[2] ?? "";
  let major: number | undefined;
  if (range !== undefined && range !== "*" && range !== "latest") {
    const d = /^[\^~=v<>\s]*(\d+)/.exec(range);
    major = d ? Number(d[1]) : Number.NaN;
  }
  // `<4` names 4 but admits only Zod 3; `>=3.25` and `^3 || ^4` admit Zod 4.
  const hostCompatible = major === undefined ||
    (!Number.isNaN(major) && rangeAdmitsMajor(range!, HOST_ZOD_MAJOR));
  return { range, subpath, major, hostCompatible };
}

/** Absolute path of `zod<subpath>` in the host's own Zod package, or undefined when it has no such export. */
function resolveHostZodSubpath(subpath: string): string | undefined {
  try {
    return Bun.resolveSync(`zod${subpath}`, import.meta.dir);
  } catch {
    return undefined;
  }
}

let hostZodModuleSource: string | undefined;

/**
 * Source of the module root Zod imports resolve to: every export of the host
 * Zod namespace, read from `globalThis.__swamp_zod` when the bundle loads.
 * Export names come from the host package, so default, named, and namespace
 * imports all bind; reserved words (`enum`, `null`) are fine as export names.
 */
function hostZodModule(): string {
  if (hostZodModuleSource !== undefined) return hostZodModuleSource;
  const names = Object.keys(hostZod).filter((k) => k !== "default" && /^[A-Za-z_$][\w$]*$/.test(k));
  hostZodModuleSource = [
    "const __z = globalThis.__swamp_zod;",
    'if (__z == null) throw new Error("Swamp host Zod is not installed: set globalThis.__swamp_zod before importing this bundle");',
    ...names.map((n, i) => `const __z${i} = __z[${JSON.stringify(n)}];`),
    `export { ${names.map((n, i) => `__z${i} as ${n}`).join(", ")} };`,
    "export default __z.default ?? __z;",
    "",
  ].join("\n");
  return hostZodModuleSource;
}

/**
 * Bun.build plugin for Swamp's host Zod injection, done by module resolution
 * instead of rewriting bundle text (so string literals and template text that
 * look like imports are never touched):
 * - a root import compatible with the host (`zod`, `npm:zod@4.x`) resolves to
 *   a module re-exporting `globalThis.__swamp_zod`, so default, named, and
 *   namespace imports all work;
 * - a compatible subpath (`npm:zod@4/v4/core`, `zod/mini`) stays an external
 *   import of that file in the host's Zod package, so it has the subpath's
 *   own exports and shares the host's classes;
 * - any other major (`npm:zod@3`) is a bundle error, as Swamp's loader
 *   rejects Zod 3 imports (bundle.ts rejectZodV3Imports).
 *
 * A bare specifier is read through the deno.json import map first, found
 * as the Deno imports plugin finds it (from the first entry point's
 * directory): the target decides. `"zod": "npm:zod@3"` is rejected,
 * `"z": "npm:zod@4"` gets the host's Zod, and `"zod": "./vendor/zod.ts"` is
 * left to the import map. An unmapped `zod` is the host's.
 */
export function createHostZodPlugin(): BunPlugin {
  return {
    name: "swamp-host-zod",
    setup(build) {
      const first = (build as { config?: Bun.BuildConfig }).config?.entrypoints?.[0];
      let resolver: DenoResolver | undefined;
      const importMapTarget = (specifier: string, importer: string): string | undefined => {
        if (typeof first !== "string") return undefined;
        // Only import-map targets are read here: nothing is fetched.
        resolver ??= createDenoResolver({ root: dirname(resolve(first)), allowRemote: false });
        return resolver.importMapTarget(specifier, isAbsolute(importer) ? importer : undefined);
      };
      // Bare and `npm:` specifiers: any of them may map to Zod.
      build.onResolve({ filter: /^[^./\\]/ }, (args) => {
        if (isAbsolute(args.path)) return undefined;
        const target = importMapTarget(args.path, args.importer);
        // `npm:/zod@4` is `npm:zod@4`, inline or as a target (dependency preparation leaves out both).
        const spec = parseZodSpecifier((target ?? args.path).replace(/^npm:\//, "npm:"));
        if (!spec) return undefined;
        const shown = target === undefined ? `"${args.path}"` : `"${args.path}" (mapped to "${target}")`;
        if (!spec.hostCompatible) {
          const which = Number.isNaN(spec.major) || spec.major === HOST_ZOD_MAJOR
            ? `range "${spec.range}"`
            : `Zod ${spec.major}`;
          throw new Error(
            `Unsupported Zod import ${shown} (${which}): Swamp supplies only Zod ${HOST_ZOD_MAJOR} to ` +
              `extensions. Port the extension to Zod ${HOST_ZOD_MAJOR}, or pass --self-contained to bundle its own copy.`,
          );
        }
        if (spec.subpath === "") return { path: "zod", namespace: HOST_ZOD_NAMESPACE };
        const file = resolveHostZodSubpath(spec.subpath);
        if (!file) {
          throw new Error(`Unsupported Zod import ${shown}: the host's Zod package has no "zod${spec.subpath}" export`);
        }
        return { path: pathToFileURL(file).href, external: true };
      });
      build.onLoad({ filter: /.*/, namespace: HOST_ZOD_NAMESPACE }, () => ({
        contents: hostZodModule(),
        loader: "js",
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// Discovery

/** `@collective/name[/more]`, optionally pinned as `@collective/name@<version>` (extension pull parseExtensionRef). */
const REGISTRY_SPEC_RE = /^@[a-z0-9_-]+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*(?:@[a-z0-9_.+-]+)?$/i;

/** Manifest keys / extension directories and the kind each holds. `behaviors` is the behavior spelling of `models`. */
const KIND_DIRS: readonly [string, Kind][] = [
  ["models", "model"],
  ["behaviors", "model"],
  ["vaults", "vault"],
  ["datastores", "datastore"],
  ["reports", "report"],
  ["webhooks", "webhook"],
];

/** Swamp's export detection (export_declaration.ts): a file is an entry only if it declares one of these. */
const EXPORT_DECLARATION_RE: Record<Kind, RegExp> = {
  model: /export\s+const\s+(model|behavior|extension)\s*[=:]/,
  vault: /export\s+const\s+vault\s*[=:]/,
  datastore: /export\s+const\s+datastore\s*[=:]/,
  report: /export\s+const\s+report\s*[=:]/,
  webhook: /export\s+const\s+webhook\s*[=:]/,
};

const PULLED_MARKER = /(^|[\\/])\.swamp[\\/](config[\\/])?pulled-extensions[\\/]/;

export interface DiscoveredEntry {
  extensionName: string;
  extensionVersion: string;
  kind: DiscoveredKind;
  entryPath: string;
  extensionDir: string;
  /**
   * Root for `ctx.extensionFile()`: the nearest manifest's directory, or its
   * `files/` for a pulled extension; undefined without a manifest.
   */
  filesDir?: string;
  /** The Swamp repo the entry belongs to; passed to methods as `ctx.repoDir`. */
  repoDir: string;
  relLabel: string;
}

function readSwampMarker(repoDir: string): Record<string, unknown> | undefined {
  const marker = join(repoDir, ".swamp.yaml");
  if (!existsSync(marker)) return undefined;
  try {
    const parsed = Bun.YAML.parse(readFileSync(marker, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The nearest ancestor of `start` (inclusive) holding `.swamp.yaml`, or undefined. */
export function findSwampRepoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".swamp.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The repo's active pulled-extensions root (Swamp's paths.ts): a
 * managed-config repo (`.swamp.yaml` `datastore.managedConfig: true`) keeps
 * pulled extensions in `.swamp/config/pulled-extensions`, others in
 * `.swamp/pulled-extensions`.
 */
export function activePulledRoot(repoDir: string): string {
  const marker = readSwampMarker(repoDir);
  const datastore = marker?.datastore as Record<string, unknown> | undefined;
  return datastore?.managedConfig === true
    ? join(repoDir, ".swamp", "config", "pulled-extensions")
    : join(repoDir, ".swamp", "pulled-extensions");
}

/**
 * Root of `ctx.extensionFile()` for an entry (model_kind_adapter.ts
 * resolveExtensionAssets): walk up from the source file to the nearest
 * `manifest.yaml`, stopping at the repo root; a pulled extension's assets are
 * in its `files/`.
 */
export function resolveExtensionFilesRoot(entryPath: string, repoDir?: string): string | undefined {
  let dir = dirname(resolve(entryPath));
  const stop = repoDir ? resolve(repoDir) : undefined;
  for (;;) {
    if (existsSync(join(dir, "manifest.yaml"))) {
      return PULLED_MARKER.test(dir + sep) ? join(dir, "files") : dir;
    }
    const parent = dirname(dir);
    if (dir === stop || parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Directories a source checkout's typed manifest entries resolve against
 * (resolve_extension_files.ts inferExtensionsRoot): from the manifest's
 * directory upwards, the first holding an `extensions/` directory or
 * `.swamp.yaml`, stopping at the repo root or $HOME.
 */
function inferExtensionsRoots(manifestDir: string, repoDir: string | undefined): string[] {
  const home = process.env.HOME ? resolve(process.env.HOME) : undefined;
  const roots: string[] = [];
  let dir = manifestDir;
  for (;;) {
    if (existsSync(join(dir, "extensions")) || existsSync(join(dir, ".swamp.yaml"))) {
      roots.push(dir);
      break;
    }
    const parent = dirname(dir);
    if (dir === repoDir || dir === home || parent === dir) break;
    dir = parent;
  }
  if (repoDir && !roots.includes(repoDir)) roots.push(repoDir);
  return roots;
}

/** Recursively finds all `manifest.yaml` files under `dir`. */
export function findManifests(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      out.push(...findManifests(full));
    } else if (ent.name === "manifest.yaml") out.push(full);
  }
  return out.sort();
}

function label(extensionName: string, kind: DiscoveredKind, base: string, file: string): string {
  return `${extensionName} [${kind}] ${relative(base, file).replace(/\\/g, "/")}`;
}

/**
 * Discovers extension entrypoints declared in a Swamp `manifest.yaml`.
 *
 * `behaviors:` is read only when `models:` is absent (extension_manifest.ts).
 * Each entry is looked up in the layouts Swamp produces:
 * - `paths.base: manifest`: next to the manifest;
 * - a pulled archive or simple layout: `<manifestDir>/<kind>/<file>`
 *   (behaviors are archived under `models/`);
 * - a source checkout: `<root>/extensions/<kind>/<file>`, with `<root>` the
 *   nearest ancestor holding `extensions/` (or the repo root);
 * - finally next to the manifest.
 */
export function discoverFromManifest(manifestPath: string, repoDir?: string): DiscoveredEntry[] {
  const absManifest = resolve(manifestPath);
  const extDir = dirname(absManifest);
  const manifest = Bun.YAML.parse(readFileSync(absManifest, "utf8")) as Record<string, unknown> | null;
  if (!manifest || typeof manifest !== "object") {
    throw new Error(`Invalid manifest.yaml at ${absManifest}`);
  }
  const ownerRepo = repoDir ?? findSwampRepoRoot(extDir) ?? extDir;
  const extensionName = String(manifest.name ?? basename(extDir));
  const extensionVersion = String(manifest.version ?? "local");
  const pulled = PULLED_MARKER.test(extDir + sep);
  const filesDir = pulled ? join(extDir, "files") : extDir;
  const baseIsManifest = (manifest.paths as Record<string, unknown> | undefined)?.base === "manifest";
  const roots = pulled ? [] : inferExtensionsRoots(extDir, findSwampRepoRoot(extDir));
  const entries: DiscoveredEntry[] = [];

  for (const [field, kind] of KIND_DIRS) {
    if (field === "behaviors" && manifest.models !== undefined) continue;
    const files = Array.isArray(manifest[field]) ? (manifest[field] as unknown[]).map(String) : [];
    const subdirs = field === "behaviors" ? ["behaviors", "models"] : [field];
    for (const f of files) {
      const candidates = [
        ...(baseIsManifest ? [join(extDir, f)] : []),
        ...subdirs.map((d) => join(extDir, d, f)),
        ...roots.flatMap((root) => subdirs.map((d) => join(root, "extensions", d, f))),
        join(extDir, f),
      ].filter((p, i, all) => all.indexOf(p) === i);
      const entryPath = candidates.find((p) => existsSync(p) && statSync(p).isFile());
      if (!entryPath) {
        throw new Error(
          `Missing ${kind} file "${f}" declared under ${field}: in ${absManifest} (checked ${candidates.join(", ")})`,
        );
      }
      entries.push({
        extensionName,
        extensionVersion,
        kind,
        entryPath,
        extensionDir: extDir,
        filesDir,
        repoDir: ownerRepo,
        relLabel: label(extensionName, kind, extDir, entryPath),
      });
    }
  }
  return entries;
}

function isExtensionSourceFile(name: string): boolean {
  if (!/\.(ts|mts|js|mjs)$/.test(name)) return false;
  if (/(\.|_)test\.(ts|mts|js|mjs)$/.test(name)) return false;
  if (name.endsWith(".d.ts")) return false;
  return true;
}

/** Source files under a kind directory that declare that kind's export (helper modules are skipped, as in Swamp). */
function walkKindDir(dir: string, kind: Kind): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith("_") || ent.name.startsWith(".") || ent.name === "node_modules") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkKindDir(full, kind));
    } else if (isExtensionSourceFile(ent.name)) {
      let source = "";
      try {
        source = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (EXPORT_DECLARATION_RE[kind].test(source)) out.push(full);
    }
  }
  return out.sort();
}

/** A manifest {@link discoverFromPath} skipped. */
export interface DiscoveryProblem {
  manifestPath: string;
  error: string;
}

/**
 * Discovers extension entrypoints from a local path:
 * - a `manifest.yaml` file
 * - a single `.ts` / `.js` entrypoint file
 * - an extension directory containing `manifest.yaml`
 * - a Swamp repo: installed extensions under its active pulled root
 *   (`.swamp/pulled-extensions/` or, for managed config,
 *   `.swamp/config/pulled-extensions/`) plus its own `extensions/<kind>/`
 * - a directory containing `models/`, `behaviors/`, `vaults/`, `datastores/`, `reports/`, `webhooks/`
 * - otherwise, any nested `manifest.yaml` (a multi-extension checkout)
 *
 * Given `problems`, an installed or nested manifest that cannot be read, or
 * that declares a missing file, is recorded there and skipped, so it does not
 * hide the other extensions; without it, the error is thrown. A manifest that
 * is the target itself always throws.
 */
export function discoverFromPath(targetPath: string, problems?: DiscoveryProblem[]): DiscoveredEntry[] {
  const fromNested = (manifestPath: string, repoDir?: string): DiscoveredEntry[] => {
    if (!problems) return discoverFromManifest(manifestPath, repoDir);
    try {
      return discoverFromManifest(manifestPath, repoDir);
    } catch (err) {
      problems.push({ manifestPath, error: String((err as Error)?.message ?? err) });
      return [];
    }
  };
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }
  const st = statSync(abs);
  if (st.isFile()) {
    if (basename(abs) === "manifest.yaml") {
      return discoverFromManifest(abs);
    }
    const extDir = dirname(abs);
    const repoDir = findSwampRepoRoot(extDir) ?? extDir;
    return [
      {
        extensionName: basename(abs, extname(abs)),
        extensionVersion: "local",
        kind: "auto",
        entryPath: abs,
        extensionDir: extDir,
        filesDir: resolveExtensionFilesRoot(abs, findSwampRepoRoot(extDir)),
        repoDir,
        relLabel: `${basename(abs)} [auto]`,
      },
    ];
  }

  // Direct extension directory with manifest.yaml
  const directManifest = join(abs, "manifest.yaml");
  if (existsSync(directManifest)) {
    return discoverFromManifest(directManifest);
  }

  const entries: DiscoveredEntry[] = [];
  const isRepo = existsSync(join(abs, ".swamp.yaml"));
  const enclosingRepo = isRepo ? abs : findSwampRepoRoot(abs);
  const repoDir = enclosingRepo ?? abs;

  // Installed extensions in the repo's active pulled root.
  if (isRepo) {
    for (const m of findManifests(activePulledRoot(abs))) {
      entries.push(...fromNested(m, abs));
    }
  }

  // Local `extensions/<kind>/` (plus a configured `modelsDir`) or direct kind subdirs.
  const modelsDir = isRepo ? readSwampMarker(abs)?.modelsDir : undefined;
  const kindDirs: [string, Kind][] = [
    ...KIND_DIRS.flatMap(([d, k]): [string, Kind][] => [[join(abs, "extensions", d), k], [join(abs, d), k]]),
    ...(typeof modelsDir === "string" ? [[resolve(abs, modelsDir), "model"] as [string, Kind]] : []),
  ];
  const seenPaths = new Set(entries.map((e) => e.entryPath));
  let localCount = 0;
  for (const [kd, kind] of kindDirs) {
    for (const file of walkKindDir(kd, kind)) {
      if (seenPaths.has(file)) continue;
      seenPaths.add(file);
      localCount++;
      entries.push({
        extensionName: basename(abs),
        extensionVersion: "local",
        kind,
        entryPath: file,
        extensionDir: abs,
        filesDir: resolveExtensionFilesRoot(file, enclosingRepo),
        repoDir,
        relLabel: label(basename(abs), kind, abs, file),
      });
    }
  }

  if (!isRepo && localCount === 0 && entries.length === 0) {
    // A multi-extension checkout: nested manifest.yaml files.
    for (const m of findManifests(abs)) {
      entries.push(...fromNested(m));
    }
  }

  return entries;
}

/**
 * Distinguishes a Swamp registry extension specifier (`@collective/name` or
 * `@collective/group/name`) from a local filesystem path. Existing local paths
 * always win over the regex.
 */
export function isRegistrySpecifier(target: string): boolean {
  if (existsSync(target)) return false;
  if (target.startsWith(".") || target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return false;
  return REGISTRY_SPEC_RE.test(target);
}

// ---------------------------------------------------------------------------
// Contract validation (src/domain/extensions/*_kind_adapter.ts)

/** A model method as Swamp's `UserMethodSchema` requires it. */
export interface MethodDef {
  description: string;
  kind?: string;
  arguments: ZodLike;
  execute: (args: unknown, ctx: unknown) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

export interface ValidatedContract {
  kind: Kind;
  exportKey: string;
  primary: Record<string, unknown>;
  exportedType: string;
  methods: string[];
  /** Model methods by name; for an `extension` export, flattened from its records. */
  methodDefs: Record<string, MethodDef>;
  /** Model resource / file output specs by name. */
  resourceSpecs: Record<string, Record<string, unknown>>;
  fileSpecs: Record<string, Record<string, unknown>>;
  /** True for a model augmentation module (`export const extension`). */
  augmentation: boolean;
  details: string;
}

interface ZodLike {
  parse(input: unknown): unknown;
  safeParse(input: unknown): unknown;
  parseAsync?(input: unknown): Promise<unknown>;
}

/** Swamp's zod_compat.ts isZodSchemaLike: an object with `_def`, `parse`, and `safeParse`. */
function isZodLike(v: unknown): v is ZodLike {
  return (
    typeof v === "object" &&
    v !== null &&
    "_def" in v &&
    typeof (v as { parse?: unknown }).parse === "function" &&
    typeof (v as { safeParse?: unknown }).safeParse === "function"
  );
}

const TYPE_PATTERN = /^@?[a-z0-9_-]+\/[a-z0-9_-]+$/;

/**
 * A model type as Swamp compares it (model_type.ts ModelType.normalize):
 * lowercase, with `::`, whitespace, and `.` as `/` separators.
 */
export function normalizeModelType(raw: string): string {
  return raw.trim().toLowerCase().replace(/::/g, "/").replace(/\s+/g, "/").replace(/\./g, "/").replace(/\/+/g, "/")
    .replace(/^\/|\/$/g, "");
}

const REPORT_NAME_PATTERN = /^@?[a-z0-9_-]+\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
const CALVER_PATTERN = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;
const METHOD_KINDS = ["create", "read", "update", "delete", "list", "action"];
const REPORT_SCOPES = ["method", "model", "workflow"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function methodProblems(name: string, m: unknown): string[] {
  if (!isRecord(m)) return [`method "${name}" is not an object`];
  const problems: string[] = [];
  if (typeof m.description !== "string") problems.push(`method "${name}" is missing .description`);
  if (m.kind !== undefined && !METHOD_KINDS.includes(String(m.kind))) {
    problems.push(`method "${name}" has invalid .kind "${String(m.kind)}" (expected ${METHOD_KINDS.join("|")})`);
  }
  if (!isZodLike(m.arguments)) problems.push(`method "${name}" .arguments is not a zod schema`);
  if (typeof m.execute !== "function") problems.push(`method "${name}" .execute is not a function`);
  return problems;
}

function outputSpecs(
  owner: string,
  field: "resources" | "files",
  value: unknown,
  problems: string[],
): Record<string, Record<string, unknown>> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    problems.push(`${owner} .${field} must be an object of specs`);
    return {};
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, spec] of Object.entries(value)) {
    if (!isRecord(spec)) {
      problems.push(`${owner} ${field}.${name} is not an object`);
      continue;
    }
    if (field === "resources" && !isZodLike(spec.schema)) problems.push(`${owner} resources.${name}.schema is not a zod schema`);
    if (field === "files" && typeof spec.contentType !== "string") problems.push(`${owner} files.${name}.contentType must be a string`);
    out[name] = spec;
  }
  return out;
}

function fail(what: string, problems: string[]): never {
  throw new Error(`${what} is invalid:\n  - ${problems.join("\n  - ")}`);
}

function checkTyped(kind: string, primary: Record<string, unknown>, callable: string, problems: string[]): string {
  const type = typeof primary.type === "string" ? primary.type : "";
  if (!TYPE_PATTERN.test(type)) problems.push(`.type "${type}" must match ${TYPE_PATTERN}`);
  if (typeof primary.name !== "string") problems.push(".name must be a string");
  if (typeof primary.description !== "string") problems.push(".description must be a string");
  if (primary.configSchema !== undefined && !isZodLike(primary.configSchema)) problems.push(".configSchema is not a zod schema");
  if (typeof primary[callable] !== "function") problems.push(`.${callable} is not a function`);
  if (problems.length > 0) fail(`${kind} ${type || "(unnamed)"}`, problems);
  return type;
}

const looksLikeDefinition = (v: unknown) => isRecord(v) && "type" in v && "methods" in v;

/**
 * Validates a loaded extension module against Swamp's kind adapter contracts
 * and returns its primary export. Every advertised method, callable, and
 * required field is checked before the module is accepted.
 */
export function validateContract(expectedKind: DiscoveredKind, mod: Record<string, unknown>): ValidatedContract {
  const modelLike = expectedKind === "auto" || expectedKind === "model";
  // Primary exports in Swamp's order; `behavior` counts only as a definition.
  const primaries: [string, Kind][] = [];
  if (modelLike) {
    if (isRecord(mod.model)) primaries.push(["model", "model"]);
    if (looksLikeDefinition(mod.behavior)) primaries.push(["behavior", "model"]);
    if (primaries.length === 2) {
      throw new Error("Module exports both `model` and `behavior`; export only one");
    }
  }
  for (const k of ["vault", "datastore", "report", "webhook"] as const) {
    if ((expectedKind === "auto" || expectedKind === k) && isRecord(mod[k])) primaries.push([k, k]);
  }

  if (primaries.length === 0) {
    if (modelLike && isRecord(mod.extension)) return validateAugmentation(mod.extension);
    const wanted = expectedKind === "auto"
      ? "model/behavior/extension/vault/datastore/report/webhook"
      : expectedKind === "model"
      ? "model/behavior/extension"
      : expectedKind;
    throw new Error(`Expected export ${wanted}, found: ${Object.keys(mod).join(", ") || "(none)"}`);
  }

  const [exportKey, kind] = primaries[0]!;
  const primary = mod[exportKey] as Record<string, unknown>;
  const problems: string[] = [];
  const base = { kind, exportKey, primary, methodDefs: {}, resourceSpecs: {}, fileSpecs: {}, augmentation: false };

  if (kind === "model") {
    const type = typeof primary.type === "string" ? primary.type : "";
    if (!type) problems.push(".type must be a non-empty string");
    else if (normalizeModelType(type).replace(/^@/, "").split("/").filter(Boolean).length < 2) {
      problems.push(`.type "${type}" needs at least two segments (@collective/name)`);
    }
    if (typeof primary.version !== "string" || !CALVER_PATTERN.test(primary.version)) {
      problems.push(`.version "${String(primary.version)}" must be CalVer YYYY.MM.DD.MICRO`);
    }
    if (primary.globalArguments !== undefined && !isZodLike(primary.globalArguments)) {
      problems.push(".globalArguments is not a zod schema");
    }
    const resourceSpecs = outputSpecs(exportKey, "resources", primary.resources, problems);
    const fileSpecs = outputSpecs(exportKey, "files", primary.files, problems);
    const methodDefs: Record<string, MethodDef> = {};
    if (!isRecord(primary.methods)) {
      problems.push(".methods must be an object of methods");
    } else {
      for (const [name, m] of Object.entries(primary.methods)) {
        const p = methodProblems(name, m);
        problems.push(...p);
        if (p.length === 0) methodDefs[name] = m as MethodDef;
      }
    }
    if (primary.checks !== undefined) {
      if (!isRecord(primary.checks)) problems.push(".checks must be an object");
      else {
        for (const [name, c] of Object.entries(primary.checks)) {
          if (!isRecord(c) || typeof c.execute !== "function" || typeof c.description !== "string") {
            problems.push(`check "${name}" needs .description and .execute()`);
          }
        }
      }
    }
    if (problems.length > 0) fail(`${exportKey} ${type || "(untyped)"}`, problems);
    const methods = Object.keys(methodDefs);
    const preview = `${methods.slice(0, 5).join(", ")}${methods.length > 5 ? ", …" : ""}`;
    return {
      ...base,
      exportedType: type,
      methods,
      methodDefs,
      resourceSpecs,
      fileSpecs,
      details: `${methods.length} method${methods.length === 1 ? "" : "s"} (${preview})`,
    };
  }

  if (kind === "vault" || kind === "datastore") {
    const type = checkTyped(kind, primary, "createProvider", problems);
    return { ...base, exportedType: type, methods: [], details: "createProvider + configSchema" };
  }

  if (kind === "webhook") {
    const type = checkTyped(kind, primary, "createHandler", problems);
    return { ...base, exportedType: type, methods: [], details: "createHandler webhook" };
  }

  // report
  const name = typeof primary.name === "string" ? primary.name : "";
  if (!REPORT_NAME_PATTERN.test(name)) problems.push(`.name "${name}" must match ${REPORT_NAME_PATTERN}`);
  if (typeof primary.description !== "string") problems.push(".description must be a string");
  if (!REPORT_SCOPES.includes(String(primary.scope))) {
    problems.push(`.scope "${String(primary.scope)}" must be one of ${REPORT_SCOPES.join("|")}`);
  }
  if (primary.labels !== undefined && !(Array.isArray(primary.labels) && primary.labels.every((l) => typeof l === "string"))) {
    problems.push(".labels must be an array of strings");
  }
  if (typeof primary.execute !== "function") problems.push(".execute is not a function");
  if (problems.length > 0) fail(`report ${name || "(unnamed)"}`, problems);
  return { ...base, exportedType: name, methods: ["execute"], details: `execute() report (${String(primary.scope)} scope)` };
}

/**
 * A model augmentation module (model_kind_adapter.ts UserExtensionSchema):
 * `export const extension = { type, methods: [{ name: method }, …], resources?, checks? }`
 * adds methods to an already registered type.
 */
function validateAugmentation(ext: Record<string, unknown>): ValidatedContract {
  const problems: string[] = [];
  const type = typeof ext.type === "string" ? ext.type : "";
  if (!type) problems.push(".type must be a non-empty string");
  const methodDefs: Record<string, MethodDef> = {};
  if (!Array.isArray(ext.methods)) {
    problems.push(".methods must be an array of { methodName: method } records");
  } else {
    ext.methods.forEach((record, i) => {
      if (!isRecord(record)) {
        problems.push(`methods[${i}] is not an object`);
        return;
      }
      for (const [name, m] of Object.entries(record)) {
        if (name in methodDefs) {
          problems.push(`method "${name}" is defined more than once`);
          continue;
        }
        const p = methodProblems(name, m);
        problems.push(...p.map((s) => `methods[${i}]: ${s}`));
        if (p.length === 0) methodDefs[name] = m as MethodDef;
      }
    });
  }
  const resourceSpecs = outputSpecs("extension", "resources", ext.resources, problems);
  if (problems.length > 0) fail(`extension for ${type || "(untyped)"}`, problems);
  const methods = Object.keys(methodDefs);
  return {
    kind: "model",
    exportKey: "extension",
    primary: ext,
    exportedType: type,
    methods,
    methodDefs,
    resourceSpecs,
    fileSpecs: {},
    augmentation: true,
    details: `augments ${type} with ${methods.length} method${methods.length === 1 ? "" : "s"} (${methods.join(", ")})`,
  };
}

// ---------------------------------------------------------------------------
// Bundling and loading

export interface LoadedEntry extends DiscoveredEntry {
  resolvedKind: Kind;
  exportKey: string;
  buildMs: number;
  loadMs: number;
  bundleBytes: number;
  bundlePath: string;
  mod: Record<string, unknown>;
  primary: Record<string, unknown>;
  exportedType: string;
  methods: string[];
  methodDefs: Record<string, MethodDef>;
  resourceSpecs: Record<string, Record<string, unknown>>;
  fileSpecs: Record<string, Record<string, unknown>>;
  /** True for an `export const extension` augmentation module. */
  augmentation: boolean;
  /** For an augmentation whose base model was loaded too: the base's label (its methods were merged there). */
  mergedInto?: string;
  /** For a base model: the augmentations whose methods were merged into it. */
  augmentedBy?: string[];
  details: string;
}

export interface LoadFailure {
  label: string;
  extensionName: string;
  entryPath: string;
  stage: "bundle" | "load/validate";
  error: string;
}

export interface BundleAndLoadResult {
  specifiers: string[];
  prepMs: number;
  loaded: LoadedEntry[];
  failures: LoadFailure[];
}

export interface BundleAndLoadOptions {
  cacheDir: string;
  /**
   * The http(s) module cache. Default `<cacheDir>/remote`, so one directory
   * holds everything a later offline run needs.
   */
  remoteCacheDir?: string;
  outDir: string;
  selfContained?: boolean;
  /** Optional `env` passed to `prepareExtensionDeps` (e.g. a PATH with a deno trap). */
  env?: Record<string, string | undefined>;
}

/** Bun.build throws an AggregateError ("Bundle failed") whose `errors` carry the real messages. */
function buildErrorMessage(err: unknown): string {
  const inner = (err as { errors?: unknown[] } | undefined)?.errors;
  if (Array.isArray(inner) && inner.length > 0) {
    return inner.map((e) => String((e as { message?: unknown })?.message ?? e)).join("; ");
  }
  return String((err as Error)?.message ?? err);
}

/**
 * Augmentation methods join their base model when both are loaded; the base
 * model's own members win (model_kind_adapter.ts processSecondaryExport).
 */
function mergeAugmentations(loaded: LoadedEntry[]): void {
  for (const aug of loaded.filter((l) => l.augmentation)) {
    const augType = normalizeModelType(aug.exportedType);
    const baseEntry = loaded.find((l) =>
      l.resolvedKind === "model" && !l.augmentation && normalizeModelType(l.exportedType) === augType
    );
    if (!baseEntry) continue;
    for (const [name, def] of Object.entries(aug.methodDefs)) {
      if (name in baseEntry.methodDefs) continue;
      baseEntry.methodDefs[name] = def;
      baseEntry.methods.push(name);
    }
    baseEntry.resourceSpecs = { ...aug.resourceSpecs, ...baseEntry.resourceSpecs };
    baseEntry.augmentedBy = [...(baseEntry.augmentedBy ?? []), aug.relLabel];
    aug.mergedInto = baseEntry.relLabel;
  }
}

/** `options.remoteCacheDir`, or `<cacheDir>/remote`. */
export function remoteCacheDirOf(options: Pick<BundleAndLoadOptions, "cacheDir" | "remoteCacheDir">): string {
  return resolve(options.remoteCacheDir ?? join(options.cacheDir, "remote"));
}

/**
 * The dependencies of `entries`: npm:/jsr: packages installed into
 * `options.cacheDir`, and http(s) modules (with the packages they import)
 * fetched into the remote cache (`remoteCacheDirOf`). Done once for all
 * entries, and when that fails (an entry that does not parse, a package that
 * does not install, a module that does not download) per entry, so one broken
 * entry is reported as its own failure instead of sinking the rest. Calling it
 * again with the same entries and caches is a cache hit (no network), which
 * lets a sandboxed run without network bundle what an earlier run prepared.
 */
export async function prepareEntryDeps(
  entries: readonly DiscoveredEntry[],
  options: Pick<BundleAndLoadOptions, "cacheDir" | "remoteCacheDir" | "selfContained" | "env">,
): Promise<{ depsOf: (PreparedExtensionDeps | Error)[]; prepMs: number }> {
  const provided = options.selfContained ? [] : [...HOST_PROVIDED_PACKAGES];
  const remoteCacheDir = remoteCacheDirOf(options);
  const prepare = async (paths: string[]) => {
    const install = (specifiers?: string[]) =>
      prepareExtensionDeps(paths, { cacheDir: options.cacheDir, provided, env: options.env, specifiers });
    const deps = await install();
    if (deps.remote.length === 0) return deps;
    // Remote modules can import packages the local scan cannot see: install those too.
    const { packages } = await prefetchRemote(deps.remote, {
      root: dirname(resolve(paths[0]!)),
      cacheDir: options.cacheDir,
      remoteCacheDir,
    });
    return packages.length === 0 ? deps : { ...(await install(packages)), remote: deps.remote };
  };
  const prepStart = performance.now();
  let depsOf: (PreparedExtensionDeps | Error)[];
  try {
    const shared = await prepare(entries.map((e) => e.entryPath));
    depsOf = entries.map(() => shared);
  } catch {
    depsOf = [];
    for (const entry of entries) {
      depsOf.push(await prepare([entry.entryPath]).catch((err: unknown) => new Error(buildErrorMessage(err))));
    }
  }
  return { depsOf, prepMs: performance.now() - prepStart };
}

/**
 * Prepares shared npm:/jsr: dependencies once, bundles every discovered
 * extension with `Bun.build()` + `createDenoImportsPlugin()` (and, unless
 * `selfContained`, the host Zod plugin), writes each bundle with its
 * companion assets, dynamically imports it, and validates its Swamp contract.
 */
export async function bundleAndLoadExtensions(
  entries: readonly DiscoveredEntry[],
  options: BundleAndLoadOptions,
): Promise<BundleAndLoadResult> {
  mkdirSync(options.cacheDir, { recursive: true });
  mkdirSync(options.outDir, { recursive: true });
  const remoteCacheDir = remoteCacheDirOf(options);

  const { depsOf, prepMs } = await prepareEntryDeps(entries, options);
  const specifiers = [
    ...new Set(depsOf.flatMap((d) => (d instanceof Error ? [] : d.specifiers))),
  ].sort();

  const loaded: LoadedEntry[] = [];
  const failures: LoadFailure[] = [];
  const outRoot = resolve(options.outDir);

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const deps = depsOf[i]!;
    if (deps instanceof Error) {
      failures.push({
        label: entry.relLabel,
        extensionName: entry.extensionName,
        entryPath: entry.entryPath,
        stage: "bundle",
        error: `dependency preparation failed: ${deps.message}`,
      });
      continue;
    }
    const safeName = `${i}_${entry.relLabel.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
    // One directory per entry: companion assets are written beside its entry
    // point at the relative paths the bundle refers to them by.
    const bundleDir = join(outRoot, safeName);
    let bundlePath = "";
    let bundleBytes = 0;
    let buildMs = 0;
    try {
      const t0 = performance.now();
      const res = await Bun.build({
        entrypoints: [entry.entryPath],
        target: "bun",
        format: "esm",
        plugins: [
          ...(options.selfContained ? [] : [createHostZodPlugin()]),
          createDenoImportsPlugin({
            cacheDir: deps.cacheDir,
            aliases: deps.aliases,
            remoteCacheDir,
          }),
        ],
      });
      buildMs = performance.now() - t0;
      if (!res.success) {
        const msg = res.logs.map((l) => l.message).join("; ");
        throw new Error(`Bun.build failed: ${msg}`);
      }
      for (const output of res.outputs) {
        const dest = resolve(bundleDir, output.path);
        if (!dest.startsWith(bundleDir + sep)) {
          throw new Error(`Bun.build emitted ${output.path} outside the bundle directory`);
        }
        mkdirSync(dirname(dest), { recursive: true });
        const bytes = new Uint8Array(await output.arrayBuffer());
        writeFileSync(dest, bytes);
        if (output.kind === "entry-point") {
          bundlePath = dest;
          bundleBytes = bytes.byteLength;
        }
      }
      if (!bundlePath) throw new Error("Bun.build emitted no entry point");
    } catch (err) {
      failures.push({
        label: entry.relLabel,
        extensionName: entry.extensionName,
        entryPath: entry.entryPath,
        stage: "bundle",
        error: buildErrorMessage(err),
      });
      continue;
    }

    try {
      const t0 = performance.now();
      const mod = (await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}_${i}`)) as Record<string, unknown>;
      const loadMs = performance.now() - t0;
      const contract = validateContract(entry.kind, mod);
      loaded.push({
        ...entry,
        resolvedKind: contract.kind,
        exportKey: contract.exportKey,
        buildMs,
        loadMs,
        bundleBytes,
        bundlePath,
        mod,
        primary: contract.primary,
        exportedType: contract.exportedType,
        methods: [...contract.methods],
        methodDefs: { ...contract.methodDefs },
        resourceSpecs: contract.resourceSpecs,
        fileSpecs: contract.fileSpecs,
        augmentation: contract.augmentation,
        details: contract.details,
      });
    } catch (err) {
      failures.push({
        label: entry.relLabel,
        extensionName: entry.extensionName,
        entryPath: entry.entryPath,
        stage: "load/validate",
        error: String((err as Error)?.stack ?? err),
      });
    }
  }

  mergeAugmentations(loaded);
  return { specifiers, prepMs, loaded, failures };
}

/**
 * Parses `key=value` CLI flags into an object. Values that are valid JSON
 * primitives/arrays/objects (e.g. `true`, `42`, `["a"]`, `{"k":1}`) are decoded;
 * everything else stays a string.
 */
export function parseKeyValuePairs(pairs: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid key=value pair: "${pair}" (expected name=value)`);
    }
    const key = pair.slice(0, eq).trim();
    const rawVal = pair.slice(eq + 1);
    let value: unknown = rawVal;
    if (
      rawVal === "true" ||
      rawVal === "false" ||
      rawVal === "null" ||
      /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawVal) ||
      (rawVal.startsWith("{") && rawVal.endsWith("}")) ||
      (rawVal.startsWith("[") && rawVal.endsWith("]"))
    ) {
      try {
        value = JSON.parse(rawVal);
      } catch {
        value = rawVal;
      }
    }
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sensitive output (data_writer.ts prepareSensitiveResourceData)

/** Vault name used in the references that stand in for sensitive values. */
export const RUNNER_VAULT = "buno-runner";
const VAULT_REF_RE = /^\$\{\{\s*vault\.get\('([^']+)',\s*'([^']+)'\)\s*\}\}$/;

type SchemaDef = { type?: string; [k: string]: unknown };
const defOf = (s: unknown): SchemaDef | undefined =>
  (s as { _zod?: { def?: SchemaDef } } | undefined)?._zod?.def ??
  ((s as { _def?: SchemaDef } | undefined)?._def as SchemaDef | undefined);

/** `.meta({ sensitive: true })` on a schema, read through the schema's own Zod instance. */
function markedSensitive(schema: unknown): boolean {
  try {
    const meta = (schema as { meta?: () => unknown }).meta?.();
    return isRecord(meta) && meta.sensitive === true;
  } catch {
    return false;
  }
}

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "catch", "readonly", "nonoptional", "success"]);

/** The schema under optional/nullable/default/pipe wrappers, with whether any layer is marked sensitive. */
function unwrap(schema: unknown): { inner: unknown; sensitive: boolean } {
  let s = schema;
  let sensitive = false;
  for (let i = 0; i < 32; i++) {
    if (markedSensitive(s)) sensitive = true;
    const def = defOf(s);
    if (!def) break;
    if (def.type && WRAPPERS.has(def.type)) s = def.innerType;
    else if (def.type === "pipe") {
      // `.transform()` puts the marked schema on the input side: check it, and
      // keep walking it when the output is only the transform.
      if (def.in !== undefined && unwrap(def.in).sensitive) sensitive = true;
      const outType = defOf(def.out)?.type;
      s = def.out !== undefined && outType !== "transform" ? def.out : def.in;
    }
    else if (def.type === "lazy" && typeof def.getter === "function") s = (def.getter as () => unknown)();
    else break;
  }
  return { inner: s, sensitive };
}

/** True when `schema` holds a sensitive field anywhere below its root. */
function containsSensitive(schema: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  const { inner, sensitive } = unwrap(schema);
  if (sensitive && depth > 0) return true;
  const def = defOf(inner);
  if (!def) return false;
  const children: unknown[] = [];
  if (def.type === "object" && isRecord(def.shape)) children.push(...Object.values(def.shape), def.catchall);
  if (def.type === "array" || def.type === "set") children.push(def.element ?? def.valueType);
  if (def.type === "record" || def.type === "map") children.push(def.valueType);
  if (def.type === "tuple" && Array.isArray(def.items)) children.push(...def.items, def.rest);
  if (def.type === "union" && Array.isArray(def.options)) children.push(...def.options);
  if (def.type === "intersection") children.push(def.left, def.right);
  return children.some((c) => c !== undefined && containsSensitive(c, depth + 1));
}

/**
 * Paths (key arrays) of the sensitive fields a resource schema declares. A
 * marked field inside an array, record, tuple, or union protects the whole
 * containing field. At the root, the fields of every union option and
 * intersection side count. Root metadata does not count, as in Swamp.
 */
export function sensitiveFieldPaths(schema: unknown, prefix: string[] = [], depth = 0): string[][] {
  if (depth > 16) return [];
  const { inner } = unwrap(schema);
  const def = defOf(inner);
  if (!def) return [];
  if (def.type === "object" && isRecord(def.shape)) {
    // A sensitive catchall names no keys: below the root it protects the whole
    // field (at the root, sensitiveDynamicKeys protects the keys the data has).
    if (prefix.length > 0 && def.catchall !== undefined && containsSensitive(def.catchall, 1)) return [prefix];
    const out: string[][] = [];
    for (const [key, field] of Object.entries(def.shape)) {
      const path = [...prefix, key];
      const u = unwrap(field);
      if (u.sensitive) out.push(path);
      else out.push(...sensitiveFieldPaths(field, path, depth + 1));
    }
    return out;
  }
  if (prefix.length > 0) return containsSensitive(inner, 1) ? [prefix] : [];
  const parts = def.type === "union" && Array.isArray(def.options)
    ? def.options
    : def.type === "intersection"
    ? [def.left, def.right]
    : [];
  const seen = new Set<string>();
  return parts
    .flatMap((p) => sensitiveFieldPaths(p, prefix, depth + 1))
    .filter((p) => !seen.has(p.join("\0")) && seen.add(p.join("\0")));
}

/**
 * Top-level keys of `data` that a root record of sensitive values, or a root
 * object's sensitive catchall, protects: keys the schema cannot name.
 */
function sensitiveDynamicKeys(schema: unknown, data: Record<string, unknown>, depth = 0): string[] {
  if (depth > 16) return [];
  const def = defOf(unwrap(schema).inner);
  if (!def) return [];
  if (def.type === "record") return containsSensitive(def.valueType, 1) ? Object.keys(data) : [];
  if (def.type === "object") {
    if (def.catchall === undefined || !containsSensitive(def.catchall, 1)) return [];
    const named = isRecord(def.shape) ? def.shape : {};
    return Object.keys(data).filter((k) => !Object.hasOwn(named, k));
  }
  const parts = def.type === "union" && Array.isArray(def.options)
    ? def.options
    : def.type === "intersection"
    ? [def.left, def.right]
    : [];
  return [...new Set(parts.flatMap((p) => sensitiveDynamicKeys(p, data, depth + 1)))];
}

function sanitizeVaultKey(key: string): string {
  // A quote would end the key early in the `vault.get('…', '…')` reference,
  // which readResource could then no longer resolve.
  return key.replace(/@/g, "").replace(/[\\/]/g, "-").replace(/\.\.+/g, ".").replace(/\0/g, "").replace(/'/g, "%27");
}

/** Secret cleartext values kept for `readResource()`, keyed by vault key. */
type RunnerVault = Map<string, unknown>;

/**
 * Replaces sensitive values in a copy of `data` with Swamp's vault reference
 * string, storing the cleartext in `vault`. Returns the protected copy and
 * the dot paths it protected.
 */
function protectSensitive(
  data: Record<string, unknown>,
  spec: Record<string, unknown> | undefined,
  keyPrefix: string,
  vault: RunnerVault,
): { data: Record<string, unknown>; protectedPaths: string[] } {
  // The JSON shape, as Swamp persists it (data_writer.ts): functions and
  // other values structuredClone refuses are dropped, dates become strings.
  const copy = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  if (!spec) return { data: copy, protectedPaths: [] };
  const seen = new Set<string>();
  const paths: string[][] = (spec.sensitiveOutput === true
    ? Object.keys(copy).filter((k) => copy[k] !== null && copy[k] !== undefined).map((k) => [k])
    : [...sensitiveFieldPaths(spec.schema), ...sensitiveDynamicKeys(spec.schema, copy).map((k) => [k])])
    .filter((p) => !seen.has(p.join("\0")) && seen.add(p.join("\0")))
    // Shorter first: a protected field's own sensitive fields are then skipped, not vaulted twice.
    .sort((a, b) => a.length - b.length);
  const protectedPaths: string[] = [];
  for (const path of paths) {
    let parent: Record<string, unknown> | undefined = copy;
    for (const k of path.slice(0, -1)) {
      const next: unknown = parent?.[k];
      parent = isRecord(next) ? next : undefined;
    }
    const last = path[path.length - 1]!;
    if (!parent || parent[last] === null || parent[last] === undefined) continue;
    const dot = path.join(".");
    const base = sanitizeVaultKey(`${keyPrefix}/${dot}`);
    // Paths that sanitize alike (`a/b` and `a-b`) still get keys of their own.
    let key = base;
    for (let n = 2; vault.has(key); n++) key = `${base}~${n}`;
    vault.set(key, parent[last]);
    parent[last] = `\${{ vault.get('${RUNNER_VAULT}', '${key}') }}`;
    protectedPaths.push(dot);
  }
  return { data: copy, protectedPaths };
}

/** Resolves runner vault references in `value` back to their cleartext (readResource does). */
function revealSensitive(value: unknown, vault: RunnerVault): unknown {
  if (typeof value === "string") {
    const m = VAULT_REF_RE.exec(value);
    return m && m[1] === RUNNER_VAULT && vault.has(m[2]!) ? structuredClone(vault.get(m[2]!)) : value;
  }
  if (Array.isArray(value)) return value.map((v) => revealSensitive(v, vault));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revealSensitive(v, vault)]));
  return value;
}

/**
 * Replaces every occurrence of a secret (string values, and numbers written
 * out, of 4+ characters) with `***`, in strings and property names; a number
 * equal to a secret becomes `***`. Objects reached more than once (shared or circular) map to the same
 * scrubbed copy, so no reference escapes unscrubbed; dates, regexps, and
 * binary data are kept, maps, sets, and errors are rebuilt scrubbed.
 */
function scrubSecrets<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  const memo = new Map<object, unknown>();
  const scrubString = (s: string) => secrets.reduce((acc, secret) => acc.split(secret).join("***"), s);
  const scrub = (v: unknown): unknown => {
    if (typeof v === "string") return scrubString(v);
    // A secret number (a sensitive `z.number()` field) is replaced whole.
    if (typeof v === "number" || typeof v === "bigint") return secrets.includes(String(v)) ? "***" : v;
    if (typeof v !== "object" || v === null) return v;
    if (memo.has(v)) return memo.get(v);
    if (v instanceof Date || v instanceof RegExp || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      memo.set(v, out);
      for (const x of v) out.push(scrub(x));
      return out;
    }
    if (v instanceof Map) {
      const out = new Map<unknown, unknown>();
      memo.set(v, out);
      for (const [k, x] of v) out.set(scrub(k), scrub(x));
      return out;
    }
    if (v instanceof Set) {
      const out = new Set<unknown>();
      memo.set(v, out);
      for (const x of v) out.add(scrub(x));
      return out;
    }
    const out: Record<string, unknown> = v instanceof Error
      ? (Object.assign(new Error(scrubString(v.message)), {
        name: v.name,
        stack: scrubString(v.stack ?? ""),
      }) as unknown as Record<string, unknown>)
      : {};
    memo.set(v, out);
    // Property names too: a secret used as a key is still the secret.
    for (const [k, x] of Object.entries(v)) out[scrubString(k)] = scrub(x);
    return out;
  };
  return scrub(value) as T;
}

/**
 * `JSON.stringify` that never throws on extension values: bigints become
 * strings, circular references `"[Circular]"`, and errors carry their name
 * and message.
 */
export function safeStringify(value: unknown, space?: number): string {
  const ancestors: unknown[] = [];
  const json = JSON.stringify(
    value,
    function (this: unknown, _key: string, v: unknown) {
      if (typeof v === "bigint") return v.toString();
      if (typeof v !== "object" || v === null) return v;
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(v)) return "[Circular]";
      const out = v instanceof Error ? { ...v, name: v.name, message: v.message } : v;
      if (out !== v) ancestors.push(v);
      ancestors.push(out);
      return out;
    },
    space,
  );
  return json ?? "undefined";
}

function secretsOf(vault: RunnerVault): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") {
      if (v.length < 4) return;
      out.add(v);
      // As it appears in JSON text (logged props, a stringified value): quotes,
      // backslashes, and control characters escaped.
      out.add(JSON.stringify(v).slice(1, -1));
    } else if (typeof v === "number" || typeof v === "bigint") {
      // As it appears in text (a log line, a stringified value).
      if (String(v).length >= 4) out.add(String(v));
    } else if (Array.isArray(v)) v.forEach(add);
    else if (isRecord(v)) Object.values(v).forEach(add);
  };
  for (const v of vault.values()) add(v);
  // Longest first, so a secret containing another is replaced whole.
  return [...out].sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// Method execution

/** Swamp's DataHandle (model.ts), as the runner produces it. */
export interface DataHandle {
  name: string;
  specName: string;
  kind: "resource" | "file";
  dataId: string;
  version: number;
  size: number;
  sha256: string;
  tags: Record<string, string>;
  metadata: Record<string, unknown>;
  /** Resource data, with sensitive values replaced by vault references. */
  attributes?: Record<string, unknown>;
}

export interface RecordedResource {
  specName: string;
  name: string;
  version: number;
  /** As stored: sensitive values are vault references. */
  data: Record<string, unknown>;
  /** True when any value was protected. */
  sensitive: boolean;
  sensitiveFields: string[];
}

export interface RecordedFile {
  specName: string;
  name: string;
  version: number;
  contentType: string;
  size: number;
  sha256: string;
  binary: boolean;
  /** UTF-8 text content (omitted for binary files). */
  content?: string;
  tags?: Record<string, string>;
}

export interface MethodRunResult {
  modelType: string;
  methodName: string;
  definition: { id: string; name: string; version: number; tags: Record<string, string> };
  durationMs: number;
  /** The method's return value, with any sensitive cleartext replaced by `***`. */
  returnValue: unknown;
  /** The method's own `dataHandles` if it returned any, else every handle it wrote (as Swamp reports them). */
  dataHandles: DataHandle[];
  resources: RecordedResource[];
  files: RecordedFile[];
  logs: string[];
}

export type MethodRunStage = "global-arguments" | "inputs" | "execute";

/** A failure of {@link runModelMethod}, with the stage it stopped at and what the method produced before it. */
export class MethodRunError extends Error {
  readonly stage: MethodRunStage;
  readonly partial?: MethodRunResult;
  override readonly cause: unknown;
  constructor(stage: MethodRunStage, cause: unknown, partial?: MethodRunResult) {
    super(`${stage}: ${String((cause as Error)?.message ?? cause)}`);
    this.name = "MethodRunError";
    this.stage = stage;
    this.cause = cause;
    this.partial = partial;
  }
}

function makeLogger(prefix: string, logs: string[]) {
  const emit = (level: string) => (msg: string, props?: unknown) => {
    logs.push(`[${level}] ${prefix}: ${msg}${props !== undefined ? " " + safeStringify(props) : ""}`);
  };
  const logger = {
    trace: emit("trace"),
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    warning: emit("warn"),
    error: emit("error"),
    fatal: emit("fatal"),
    child: (bindings?: Record<string, unknown>) =>
      makeLogger(bindings ? `${prefix}(${safeStringify(bindings)})` : prefix, logs),
  };
  return logger;
}

/**
 * `ctx.extensionFile(relPath)` (extension_file_resolver.ts): synchronously
 * returns the absolute path of an existing file under the extension's asset
 * root; absolute paths and `..` segments are refused.
 */
export function resolveExtensionFile(root: string | undefined, relPath: string): string {
  if (root === undefined) {
    throw new Error(
      "ctx.extensionFile() is only available for behaviors and reports shipped via an extension manifest (no manifest.yaml found)",
    );
  }
  if (
    typeof relPath !== "string" ||
    relPath === "" ||
    isAbsolute(relPath) ||
    /^[A-Za-z]:/.test(relPath) ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`Unsafe relative path passed to ctx.extensionFile(): "${relPath}"`);
  }
  const absPath = join(root, relPath);
  try {
    lstatSync(absPath);
  } catch {
    throw new Error(`Extension file not found: ${relPath} (looked in ${root})`);
  }
  return absPath;
}

export interface RunModelMethodOptions {
  globalArgs?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  /** The definition's id (a UUID by default). */
  modelId?: string;
  /** The definition's name (default `runner-instance`). */
  definitionName?: string;
  definitionTags?: Record<string, string>;
  /** Defaults to the entry's owning repo. */
  repoDir?: string;
  /** Aborts the method's `ctx.signal`. */
  signal?: AbortSignal;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** In-memory versioned store for one model instance's data (unified_data_repository.ts semantics). */
class VersionedStore {
  readonly #items = new Map<string, { versions: Map<number, Uint8Array>; latest: number }>();
  /** The highest version each name has used: deleting never frees a number for new content (Swamp's version floor). */
  readonly #floors = new Map<string, number>();

  put(name: string, bytes: Uint8Array): number {
    let item = this.#items.get(name);
    if (!item) {
      item = { versions: new Map(), latest: 0 };
      this.#items.set(name, item);
    }
    const version = (this.#floors.get(name) ?? 0) + 1;
    this.#floors.set(name, version);
    item.versions.set(version, bytes);
    item.latest = version;
    return version;
  }

  get(name: string, version?: number): { version: number; bytes: Uint8Array } | null {
    const item = this.#items.get(name);
    if (!item) return null;
    const v = version ?? item.latest;
    const bytes = item.versions.get(v);
    return bytes ? { version: v, bytes } : null;
  }

  versions(name: string): number[] {
    return [...(this.#items.get(name)?.versions.keys() ?? [])].sort((a, b) => a - b);
  }

  /** With a version: drop it and point `latest` at the newest remaining one. Without: drop every version. */
  delete(name: string, version?: number): void {
    const item = this.#items.get(name);
    if (!item) return;
    if (version === undefined) {
      this.#items.delete(name);
      return;
    }
    item.versions.delete(version);
    if (item.versions.size === 0) this.#items.delete(name);
    else item.latest = Math.max(...item.versions.keys());
  }
}

/**
 * Executes a single method on a loaded Swamp model/behavior with an in-memory
 * Swamp context: logger, signal, definition, methodName, writeResource /
 * readResource / deleteResource, createFileWriter, extensionFile, and
 * dataRepository. Sensitive resource values (spec `sensitiveOutput: true` or
 * fields marked `.meta({ sensitive: true })`) never reach the result: stored
 * data and handles carry vault references and other output has the
 * cleartext replaced by `***`; `readResource()` still returns cleartext.
 */
export async function runModelMethod(
  entry: LoadedEntry,
  methodName: string,
  options: RunModelMethodOptions = {},
): Promise<MethodRunResult> {
  if (entry.resolvedKind !== "model") {
    throw new Error(`Cannot run method "${methodName}" on ${entry.resolvedKind} "${entry.exportedType}"`);
  }
  const method = entry.methodDefs[methodName];
  if (!method) {
    throw new Error(
      `Model "${entry.exportedType}" has no method "${methodName}". Available: ${Object.keys(entry.methodDefs).join(", ")}`,
    );
  }

  const type = entry.exportedType;
  const modelId = options.modelId ?? randomUUID();
  const definition = {
    id: modelId,
    name: options.definitionName ?? "runner-instance",
    version: 1,
    tags: { ...(options.definitionTags ?? {}) },
  };
  const logs: string[] = [];
  const resources: RecordedResource[] = [];
  const files: RecordedFile[] = [];
  const handles: DataHandle[] = [];
  const store = new VersionedStore();
  const vault: RunnerVault = new Map();
  const startedAt = performance.now();

  const snapshot = (returnValue: unknown, dataHandles?: DataHandle[]): MethodRunResult => {
    const secrets = secretsOf(vault);
    const scrub = <T>(value: T): T => scrubSecrets(value, secrets);
    // The runner's own versions, sizes, digests, and ids are never secrets: a
    // number or digit run that equals one must not be rewritten in them.
    const ownHandle = (h: DataHandle): DataHandle => {
      const s = scrub(h);
      return {
        ...s,
        dataId: h.dataId,
        version: h.version,
        size: h.size,
        sha256: h.sha256,
        metadata: {
          ...s.metadata,
          lifetime: h.metadata.lifetime,
          garbageCollection: h.metadata.garbageCollection,
          ownerDefinition: h.metadata.ownerDefinition,
        },
      };
    };
    return {
      modelType: type,
      methodName,
      definition,
      durationMs: performance.now() - startedAt,
      returnValue: scrub(returnValue),
      dataHandles: dataHandles && dataHandles.length > 0
        ? dataHandles.map((h) => (handles.includes(h) ? ownHandle(h) : scrub(h)))
        : handles.map(ownHandle),
      resources: resources.map((r) => ({ ...scrub(r), version: r.version })),
      files: files.map((f) => ({ ...scrub(f), version: f.version, size: f.size, sha256: f.sha256 })),
      logs: scrub(logs),
    };
  };

  const parse = async (schema: unknown, input: unknown) => {
    if (!isZodLike(schema)) return input;
    return typeof schema.parseAsync === "function" ? await schema.parseAsync(input) : schema.parse(input);
  };
  let globalArgs: Record<string, unknown>;
  try {
    globalArgs = (await parse(entry.primary.globalArguments, options.globalArgs ?? {})) as Record<string, unknown>;
  } catch (err) {
    throw new MethodRunError("global-arguments", err, snapshot(undefined));
  }
  let parsedInputs: unknown;
  try {
    parsedInputs = await parse(method.arguments, options.inputs ?? {});
  } catch (err) {
    throw new MethodRunError("inputs", err, snapshot(undefined));
  }

  const handleFor = (
    kind: "resource" | "file",
    specName: string,
    name: string,
    version: number,
    bytes: Uint8Array,
    spec: Record<string, unknown>,
    extraTags: Record<string, string> | undefined,
    contentType: string,
  ): DataHandle => {
    const tags: Record<string, string> = {
      type: kind,
      ...definition.tags,
      ...((spec.tags as Record<string, string> | undefined) ?? {}),
      ...(extraTags ?? {}),
      specName,
      modelName: definition.name,
    };
    return {
      name,
      specName,
      kind,
      dataId: randomUUID(),
      version,
      size: bytes.byteLength,
      sha256: sha256(bytes),
      tags,
      metadata: {
        contentType,
        lifetime: spec.lifetime ?? "infinite",
        garbageCollection: spec.garbageCollection ?? 10,
        streaming: spec.streaming === true,
        tags,
        ownerDefinition: { ownerType: "model-method", ownerRef: modelId },
      },
    };
  };

  const declaredResources = Object.keys(entry.resourceSpecs);
  const declaredFiles = Object.keys(entry.fileSpecs);
  const sameModel = (t: unknown, id: string) => {
    const typeName = typeof t === "string" ? t : String((t as { normalized?: unknown })?.normalized ?? t);
    return normalizeModelType(typeName).replace(/^@/, "") === normalizeModelType(type).replace(/^@/, "") &&
      (id === modelId || id === definition.name);
  };

  const readResource = async (name: string, version?: number): Promise<Record<string, unknown> | null> => {
    const hit = store.get(name, version);
    if (!hit || hit.bytes.byteLength === 0) return null;
    const parsed = JSON.parse(decoder.decode(hit.bytes)) as unknown;
    if (!isRecord(parsed)) throw new Error(`Resource "${name}" content is not a JSON object`);
    return revealSensitive(parsed, vault) as Record<string, unknown>;
  };

  let tempFileDir: string | undefined;
  /** Makes each write's vault keys its own: versions of one name, and names that sanitize alike, never share one. */
  let writeSeq = 0;

  const ctx = {
    signal: options.signal ?? new AbortController().signal,
    repoDir: options.repoDir ?? entry.repoDir,
    modelType: type,
    modelId,
    globalArgs,
    definition,
    methodName,
    logger: makeLogger(type, logs),
    extensionFile: (relPath: string): string => resolveExtensionFile(entry.filesDir, relPath),
    writeResource: async (
      specName: string,
      name: string,
      data: Record<string, unknown>,
      overrides?: { tags?: Record<string, string> },
    ): Promise<DataHandle> => {
      const spec = entry.resourceSpecs[specName];
      if (!spec) {
        throw new Error(
          `Undeclared resource spec '${specName}' in behavior '${type}'. Declared resource specs: ${declaredResources.join(", ") || "(none)"}`,
        );
      }
      if (typeof name !== "string" || name === "") throw new Error("writeResource: name must be a non-empty string");
      if (!isRecord(data)) throw new Error("writeResource: data must be an object");
      const keyPrefix = `${type}/${modelId}/${methodName}/${specName}/${name}/${++writeSeq}`;
      const { data: stored, protectedPaths } = protectSensitive(data, spec, keyPrefix, vault);
      const bytes = encoder.encode(JSON.stringify(stored));
      const version = store.put(name, bytes);
      const tags = {
        ...(overrides?.tags ?? {}),
        ...(protectedPaths.length > 0
          ? { "_swamp.sensitiveFields": spec.sensitiveOutput === true ? "*" : JSON.stringify(protectedPaths) }
          : {}),
      };
      const handle = handleFor("resource", specName, name, version, bytes, spec, tags, "application/json");
      handle.attributes = structuredClone(stored);
      handles.push(handle);
      resources.push({
        specName,
        name,
        version,
        data: structuredClone(stored),
        sensitive: protectedPaths.length > 0,
        sensitiveFields: protectedPaths,
      });
      return handle;
    },
    readResource,
    deleteResource: async (name: string): Promise<void> => {
      store.delete(name);
    },
    createFileWriter: (
      specName: string,
      name: string,
      overrides?: { contentType?: string; tags?: Record<string, string>; streaming?: boolean },
    ) => {
      const spec = entry.fileSpecs[specName];
      if (!spec) {
        throw new Error(
          `Undeclared file spec '${specName}' in behavior '${type}'. Declared file specs: ${declaredFiles.join(", ") || "(none)"}`,
        );
      }
      const contentType = overrides?.contentType ?? String(spec.contentType ?? "application/octet-stream");
      const lines: string[] = [];
      let used = false;
      let finalized = false;
      let filePath: string | undefined;
      const assertOpen = () => {
        if (finalized) throw new Error(`DataWriter "${name}" has already been finalized`);
      };
      const complete = (bytes: Uint8Array): DataHandle => {
        finalized = true;
        // Files share the model's data store with resources, so
        // dataRepository reads them back and versions are per data name.
        const version = store.put(name, bytes);
        const handle = handleFor("file", specName, name, version, bytes, spec, overrides?.tags, contentType);
        handles.push(handle);
        let text: string | undefined;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          text = undefined;
        }
        const binary = text === undefined || /\0/.test(text);
        files.push({
          specName,
          name,
          version,
          contentType,
          size: bytes.byteLength,
          sha256: handle.sha256,
          binary,
          ...(binary ? {} : { content: text }),
          ...(overrides?.tags ? { tags: overrides.tags } : {}),
        });
        return handle;
      };
      return {
        dataId: randomUUID(),
        name,
        writeAll: async (content: Uint8Array): Promise<DataHandle> => {
          assertOpen();
          return complete(new Uint8Array(content));
        },
        writeText: async (text: string): Promise<DataHandle> => {
          assertOpen();
          return complete(encoder.encode(text));
        },
        writeLine: async (line: string): Promise<void> => {
          assertOpen();
          used = true;
          lines.push(`${line}\n`);
        },
        writeStream: async (
          stream: ReadableStream<Uint8Array>,
          streamOptions?: { onLine?: (line: string) => void },
        ): Promise<DataHandle> => {
          assertOpen();
          const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
          if (streamOptions?.onLine) {
            for (const line of decoder.decode(bytes).split("\n")) if (line) streamOptions.onLine(line);
          }
          return complete(bytes);
        },
        getFilePath: async (): Promise<string> => {
          assertOpen();
          used = true;
          tempFileDir ??= mkdtempSync(join(tmpdir(), "buno-swamp-file-"));
          filePath ??= join(tempFileDir, `${randomUUID()}.raw`);
          return filePath;
        },
        finalize: async (): Promise<DataHandle> => {
          assertOpen();
          if (!used) throw new Error(`DataWriter "${name}" has not been used — nothing to finalize`);
          if (filePath !== undefined) {
            return complete(existsSync(filePath) ? new Uint8Array(readFileSync(filePath)) : new Uint8Array());
          }
          return complete(encoder.encode(lines.join("")));
        },
      };
    },
    dataRepository: {
      findByName: async (t: unknown, id: string, name: string, version?: number) => {
        if (!sameModel(t, id)) return null;
        const hit = store.get(name, version);
        if (!hit) return null;
        let attributes: unknown;
        try {
          attributes = JSON.parse(decoder.decode(hit.bytes));
        } catch {
          attributes = undefined;
        }
        return { name, version: hit.version, size: hit.bytes.byteLength, content: hit.bytes, attributes };
      },
      getContent: async (t: unknown, id: string, name: string, version?: number | string) => {
        if (!sameModel(t, id)) return null;
        const v = version === undefined || version === "latest" ? undefined : Number(version);
        return store.get(name, v)?.bytes ?? null;
      },
      listVersions: async (t: unknown, id: string, name: string) => (sameModel(t, id) ? store.versions(name) : []),
      delete: async (t: unknown, id: string, name: string, version?: number) => {
        if (sameModel(t, id)) store.delete(name, version === undefined ? undefined : Number(version));
      },
    },
  };

  let returnValue: unknown;
  try {
    returnValue = await method.execute(parsedInputs, ctx);
  } catch (err) {
    const secrets = secretsOf(vault);
    const scrubbed = err instanceof Error ? Object.assign(new Error(scrubSecrets(err.message, secrets)), {
      stack: scrubSecrets(err.stack ?? "", secrets),
    }) : scrubSecrets(err, secrets);
    throw new MethodRunError("execute", scrubbed, snapshot(undefined));
  } finally {
    if (tempFileDir) rmSync(tempFileDir, { recursive: true, force: true });
  }

  const returned = isRecord(returnValue) && Array.isArray(returnValue.dataHandles)
    ? (returnValue.dataHandles as DataHandle[])
    : undefined;
  return snapshot(returnValue, returned);
}

