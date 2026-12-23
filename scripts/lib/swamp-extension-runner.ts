/**
 * Library behind `scripts/run-swamp-extension.ts`: discovers, bundles (with
 * `Bun.build()` + buno's `createDenoImportsPlugin()`), loads, validates, and
 * runs arbitrary Swamp extensions on Bun without a `deno` binary.
 *
 * The rules follow Swamp's own (src/domain/extensions/*, src/cli/
 * resolve_extension_files.ts, src/domain/models/data_writer.ts); comments
 * name the Swamp behavior each piece mirrors.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
import { type DiscoveredKind, type Kind, type MethodDef, normalizeModelType, validateContract } from "./swamp-harness.ts";

// Contract validation and method execution live in ./swamp-harness.ts (no Bun
// APIs, so the Deno side of the method sweep runs the same code).
export * from "./swamp-harness.ts";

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
const HOST_ZOD_SUBPATH_NAMESPACE = "swamp-host-zod-subpath";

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
 * Source of the module a Zod subpath import resolves to: the exports of
 * `file`, in the host's Zod package, each named. The file itself stays an
 * external import. It is not imported directly, because Bun.build (1.4)
 * bundles `export * from "zod/mini"` of an external module into code that
 * uses an undeclared `mini`.
 */
async function hostZodSubpathModule(file: string): Promise<string> {
  const url = pathToFileURL(file).href;
  const names = Object.keys(await import(url)).map((n) => JSON.stringify(n));
  return `export { ${names.join(", ")} } from ${JSON.stringify(url)};\n`;
}

/**
 * Bun.build plugin for Swamp's host Zod injection, done by module resolution
 * instead of rewriting bundle text (so string literals and template text that
 * look like imports are never touched):
 * - a root import compatible with the host (`zod`, `npm:zod@4.x`) resolves to
 *   a module re-exporting `globalThis.__swamp_zod`, so default, named, and
 *   namespace imports all work;
 * - a compatible subpath (`npm:zod@4/v4/core`, `zod/mini`) resolves to a
 *   module re-exporting an external import of that file in the host's Zod
 *   package, so it has the subpath's own exports and shares the host's
 *   classes;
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
      const hostFiles = new Set<string>();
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
        if (!/\.[cm]?js$/.test(file)) return { path: pathToFileURL(file).href, external: true };
        hostFiles.add(pathToFileURL(file).href);
        return { path: file, namespace: HOST_ZOD_SUBPATH_NAMESPACE };
      });
      // The import inside that module. (Bun reports namespace "file" for it, so the hook cannot ask for the module's.)
      build.onResolve({ filter: /^file:/ }, (args) => hostFiles.has(args.path) ? { path: args.path, external: true } : undefined);
      build.onLoad({ filter: /.*/, namespace: HOST_ZOD_SUBPATH_NAMESPACE }, async (args) => ({
        contents: await hostZodSubpathModule(args.path),
        loader: "js",
      }));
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
 *
 * A declared file without its kind's export is a helper module: Swamp skips it
 * (extension_loader.ts logHelperModuleSkip), so it is left out here and, given
 * `helpers`, recorded there. A file that cannot be read stays an entry, so
 * bundling reports why.
 */
export function discoverFromManifest(manifestPath: string, repoDir?: string, helpers?: HelperModule[]): DiscoveredEntry[] {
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
      if (declaresKindExport(entryPath, kind) === false) {
        helpers?.push({ file: entryPath, kind });
        continue;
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

/**
 * Whether a source file declares `kind`'s export (extension_loader.ts tests the
 * kind adapter's exportRegex against the raw source). Undefined when the file
 * cannot be read.
 */
function declaresKindExport(file: string, kind: Kind): boolean | undefined {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  return EXPORT_DECLARATION_RE[kind].test(source);
}

/** A file skipped as a helper module, as Swamp's logHelperModuleSkip reports it. */
export interface HelperModule {
  file: string;
  kind: Kind;
}

/** Swamp's debug line for a skipped helper module (extension_loader.ts logHelperModuleSkip). */
export function describeHelperModule(h: HelperModule): string {
  return `Treating ${h.file} as a helper module (no ${h.kind} export, so not a ${h.kind} entry point)`;
}

/** Source files under a kind directory that declare that kind's export (helper modules are skipped, as in Swamp). */
function walkKindDir(dir: string, kind: Kind, helpers?: HelperModule[]): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith("_") || ent.name.startsWith(".") || ent.name === "node_modules") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkKindDir(full, kind, helpers));
    } else if (isExtensionSourceFile(ent.name)) {
      const declares = declaresKindExport(full, kind);
      if (declares) out.push(full);
      else if (declares === false) helpers?.push({ file: full, kind });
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
 *
 * Files without their kind's export are helper modules and are skipped, as in
 * Swamp; given `helpers`, they are recorded there. A single file named as the
 * target is always an entry.
 */
export function discoverFromPath(
  targetPath: string,
  problems?: DiscoveryProblem[],
  helpers?: HelperModule[],
): DiscoveredEntry[] {
  const fromNested = (manifestPath: string, repoDir?: string): DiscoveredEntry[] => {
    if (!problems) return discoverFromManifest(manifestPath, repoDir, helpers);
    try {
      return discoverFromManifest(manifestPath, repoDir, helpers);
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
      return discoverFromManifest(abs, undefined, helpers);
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
    return discoverFromManifest(directManifest, undefined, helpers);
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
    for (const file of walkKindDir(kd, kind, helpers)) {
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

/** One entry's `Bun.build()` output, written to disk (not imported). */
export interface BuiltEntry extends DiscoveredEntry {
  bundlePath: string;
  bundleBytes: number;
  buildMs: number;
}

export interface BundleEntriesResult {
  specifiers: string[];
  prepMs: number;
  built: BuiltEntry[];
  failures: LoadFailure[];
}

/**
 * Prepares shared npm:/jsr: dependencies once, then bundles every discovered
 * extension with `Bun.build()` + `createDenoImportsPlugin()` (and, unless
 * `selfContained`, the host Zod plugin) and writes each bundle with its
 * companion assets. Nothing is imported, so no extension code runs here
 * (Bun macros aside: run untrusted extensions in the sandbox).
 */
export async function bundleEntries(
  entries: readonly DiscoveredEntry[],
  options: BundleAndLoadOptions,
): Promise<BundleEntriesResult> {
  mkdirSync(options.cacheDir, { recursive: true });
  mkdirSync(options.outDir, { recursive: true });
  const remoteCacheDir = remoteCacheDirOf(options);

  const { depsOf, prepMs } = await prepareEntryDeps(entries, options);
  const specifiers = [
    ...new Set(depsOf.flatMap((d) => (d instanceof Error ? [] : d.specifiers))),
  ].sort();

  const built: BuiltEntry[] = [];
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
    built.push({ ...entry, bundlePath, bundleBytes, buildMs });
  }
  return { specifiers, prepMs, built, failures };
}

/**
 * {@link bundleEntries}, then dynamically imports each bundle and validates
 * its Swamp contract.
 */
export async function bundleAndLoadExtensions(
  entries: readonly DiscoveredEntry[],
  options: BundleAndLoadOptions,
): Promise<BundleAndLoadResult> {
  const { specifiers, prepMs, built, failures } = await bundleEntries(entries, options);
  const loaded: LoadedEntry[] = [];
  for (let i = 0; i < built.length; i++) {
    const { bundlePath, bundleBytes, buildMs, ...entry } = built[i]!;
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

  // In entry order, as one loop over the entries reported them (callers read failures[0]).
  const order = (f: LoadFailure) => entries.findIndex((e) => e.entryPath === f.entryPath && e.relLabel === f.label);
  failures.sort((a, b) => order(a) - order(b));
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

