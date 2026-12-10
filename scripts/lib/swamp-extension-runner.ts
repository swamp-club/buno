/**
 * Library behind `scripts/run-swamp-extension.ts`: discovers, bundles (with
 * `Bun.build()` + buno's `createDenoImportsPlugin()`), loads, validates, and
 * runs arbitrary Swamp extensions on Bun without a `deno` binary.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { createDenoImportsPlugin, prepareExtensionDeps } from "../../src/imports/mod.ts";

export type Kind = "model" | "vault" | "datastore" | "report" | "webhook";
export type DiscoveredKind = Kind | "auto";

export const ZOD_EXTERNAL = ["npm:zod@*", "npm:zod", "zod"] as const;

const ZOD_NAMED_IMPORT_RE =
  /import\s*\{([^}]+)\}\s*from\s*["'](?:npm:)?zod(?:@(?![\^~=v]?3)[^"']*)?["']\s*;?/g;
const ZOD_STAR_IMPORT_RE =
  /import\s*\*\s*as\s+(\w+)\s+from\s*["'](?:npm:)?zod(?:@(?![\^~=v]?3)[^"']*)?["']\s*;?/g;

const REGISTRY_SPEC_RE = /^@[a-z0-9_-]+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i;

const KIND_DIRS: readonly [string, Kind][] = [
  ["models", "model"],
  ["vaults", "vault"],
  ["datastores", "datastore"],
  ["reports", "report"],
  ["webhooks", "webhook"],
];

const KIND_EXPORT_KEYS: readonly [string, Kind][] = [
  ["model", "model"],
  ["behavior", "model"],
  ["vault", "vault"],
  ["datastore", "datastore"],
  ["report", "report"],
  ["webhook", "webhook"],
];

export interface DiscoveredEntry {
  extensionName: string;
  extensionVersion: string;
  kind: DiscoveredKind;
  entryPath: string;
  extensionDir: string;
  filesDir?: string;
  relLabel: string;
}

export interface ValidatedContract {
  kind: Kind;
  exportKey: string;
  primary: Record<string, unknown>;
  exportedType: string;
  methods: string[];
  details: string;
}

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

export interface RecordedResource {
  specName: string;
  instanceName: string;
  version: string;
  data: unknown;
}

export interface RecordedFile {
  fileSpec: string;
  label: string;
  content: string;
  tags?: Record<string, string>;
}

export interface MethodRunResult {
  modelType: string;
  methodName: string;
  durationMs: number;
  returnValue: unknown;
  resources: RecordedResource[];
  files: RecordedFile[];
  logs: string[];
}

/** Rewrites external Zod 4 import statements to read from `globalThis.__swamp_zod`. */
export function rewriteZodImports(js: string): string {
  return js
    .replace(ZOD_NAMED_IMPORT_RE, (_m, imports: string) => {
      const destructured = imports
        .split(",")
        .map((s) => {
          const parts = s.trim().split(/\s+as\s+/);
          return parts.length === 2 ? `${parts[0]!.trim()}: ${parts[1]!.trim()}` : parts[0]!.trim();
        })
        .filter((s) => s.length > 0)
        .join(", ");
      return `const { ${destructured} } = globalThis.__swamp_zod;`;
    })
    .replace(ZOD_STAR_IMPORT_RE, (_m, name: string) => `const ${name} = globalThis.__swamp_zod;`);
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

/** Recursively finds all `manifest.yaml` files under `dir`. */
export function findManifests(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...findManifests(full));
    else if (ent.name === "manifest.yaml") out.push(full);
  }
  return out.sort();
}

/** Discovers extension entrypoints declared in a Swamp `manifest.yaml`. */
export function discoverFromManifest(manifestPath: string): DiscoveredEntry[] {
  const absManifest = resolve(manifestPath);
  const extDir = dirname(absManifest);
  const raw = readFileSync(absManifest, "utf8");
  const manifest = Bun.YAML.parse(raw) as Record<string, unknown> | null;
  if (!manifest || typeof manifest !== "object") {
    throw new Error(`Invalid manifest.yaml at ${absManifest}`);
  }
  const extensionName = String(manifest.name ?? basename(extDir));
  const extensionVersion = String(manifest.version ?? "local");
  const filesDir = existsSync(join(extDir, "files")) ? join(extDir, "files") : extDir;
  const entries: DiscoveredEntry[] = [];

  for (const [field, kind] of KIND_DIRS) {
    const files = Array.isArray(manifest[field]) ? (manifest[field] as string[]) : [];
    for (const f of files) {
      const candidates = [join(extDir, field, f), join(extDir, f)];
      const entryPath = candidates.find((p) => existsSync(p));
      if (!entryPath) {
        throw new Error(
          `Missing ${kind} file "${f}" declared in ${absManifest} (checked ${candidates.join(", ")})`,
        );
      }
      entries.push({
        extensionName,
        extensionVersion,
        kind,
        entryPath,
        extensionDir: extDir,
        filesDir,
        relLabel: `${extensionName} [${kind}] ${relative(extDir, entryPath).replace(/\\/g, "/")}`,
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

function walkKindDir(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith("_") || ent.name.startsWith(".") || ent.name === "node_modules") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      // Multi-file sub-extensions like `gitlab_datastore/mod.ts` use mod.ts / index.ts
      const modFile = ["mod.ts", "index.ts"].map((m) => join(full, m)).find((p) => existsSync(p));
      if (modFile) out.push(modFile);
      else out.push(...walkKindDir(full));
    } else if (isExtensionSourceFile(ent.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Discovers extension entrypoints from a local path:
 * - a `manifest.yaml` file
 * - a single `.ts` / `.js` entrypoint file
 * - an extension directory containing `manifest.yaml`
 * - a Swamp repo containing `.swamp/pulled-extensions/` and/or `extensions/`
 * - a directory containing `models/`, `vaults/`, `datastores/`, `reports/`, `webhooks/`
 */
export function discoverFromPath(targetPath: string): DiscoveredEntry[] {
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
    return [
      {
        extensionName: basename(abs, extname(abs)),
        extensionVersion: "local",
        kind: "auto",
        entryPath: abs,
        extensionDir: extDir,
        filesDir: extDir,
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

  // Swamp repo: `.swamp/pulled-extensions/**/manifest.yaml`
  const pulledRoot = join(abs, ".swamp", "pulled-extensions");
  if (existsSync(pulledRoot)) {
    for (const m of findManifests(pulledRoot)) {
      entries.push(...discoverFromManifest(m));
    }
  }

  // Local `extensions/{models,vaults,datastores,reports,webhooks}` or direct kind subdirs
  const rootsToScan = [join(abs, "extensions"), abs];
  const seenPaths = new Set(entries.map((e) => e.entryPath));
  for (const root of rootsToScan) {
    if (!existsSync(root)) continue;
    for (const [dirName, kind] of KIND_DIRS) {
      const kd = join(root, dirName);
      if (!existsSync(kd)) continue;
      for (const file of walkKindDir(kd)) {
        if (seenPaths.has(file)) continue;
        seenPaths.add(file);
        entries.push({
          extensionName: basename(abs),
          extensionVersion: "local",
          kind,
          entryPath: file,
          extensionDir: abs,
          filesDir: existsSync(join(abs, "files")) ? join(abs, "files") : abs,
          relLabel: `${basename(abs)} [${kind}] ${relative(abs, file).replace(/\\/g, "/")}`,
        });
      }
    }
  }

  if (entries.length === 0) {
    // Fall back to nested manifest.yaml files (e.g. a multi-extension checkout)
    for (const m of findManifests(abs)) {
      entries.push(...discoverFromManifest(m));
    }
  }

  return entries;
}

/** Validates a loaded extension module against Swamp's kind adapter contracts. */
export function validateContract(
  expectedKind: DiscoveredKind,
  mod: Record<string, unknown>,
): ValidatedContract {
  const candidates =
    expectedKind === "auto"
      ? KIND_EXPORT_KEYS
      : KIND_EXPORT_KEYS.filter(([, k]) => k === expectedKind);

  const matched = candidates.find(([key]) => typeof mod[key] === "object" && mod[key] !== null);
  if (!matched) {
    const wanted = candidates.map(([k]) => k).join("/");
    throw new Error(`Expected export ${wanted}, found: ${Object.keys(mod).join(", ") || "(none)"}`);
  }
  const [exportKey, kind] = matched;
  const primary = mod[exportKey] as Record<string, unknown>;

  if (kind === "model") {
    const type = String(primary.type ?? "");
    const methodsObj = (primary.methods as Record<string, unknown> | undefined) ?? {};
    const methods = Object.keys(methodsObj);
    if (!type) throw new Error(`${exportKey} export is missing .type`);
    if (methods.length === 0) throw new Error(`${exportKey} ${type} defines no methods`);
    const preview = `${methods.slice(0, 5).join(", ")}${methods.length > 5 ? ", …" : ""}`;
    return {
      kind,
      exportKey,
      primary,
      exportedType: type,
      methods,
      details: `${methods.length} method${methods.length === 1 ? "" : "s"} (${preview})`,
    };
  }

  if (kind === "vault" || kind === "datastore") {
    const type = String(primary.type ?? "");
    if (!type || typeof primary.createProvider !== "function") {
      throw new Error(`${kind} ${type || "(unnamed)"} is missing .type or .createProvider()`);
    }
    return {
      kind,
      exportKey,
      primary,
      exportedType: type,
      methods: [],
      details: "createProvider + configSchema",
    };
  }

  if (kind === "report") {
    const name = String(primary.name ?? primary.type ?? "");
    if (!name || typeof primary.execute !== "function") {
      throw new Error(`report ${name || "(unnamed)"} is missing .name or .execute()`);
    }
    return {
      kind,
      exportKey,
      primary,
      exportedType: name,
      methods: ["execute"],
      details: "execute() report",
    };
  }

  const type = String(primary.type ?? "");
  if (!type) throw new Error("webhook export is missing .type");
  return { kind, exportKey, primary, exportedType: type, methods: [], details: "webhook" };
}

export interface BundleAndLoadOptions {
  cacheDir: string;
  outDir: string;
  selfContained?: boolean;
  /** Optional `env` passed to `prepareExtensionDeps` (e.g. a PATH with a deno trap). */
  env?: Record<string, string | undefined>;
}

/**
 * Prepares shared npm:/jsr: dependencies once, bundles every discovered
 * extension with `Bun.build()` + `createDenoImportsPlugin()`, injects host Zod
 * unless `selfContained` is set, dynamically imports each bundle, and validates
 * its Swamp contract.
 */
export async function bundleAndLoadExtensions(
  entries: readonly DiscoveredEntry[],
  options: BundleAndLoadOptions,
): Promise<BundleAndLoadResult> {
  mkdirSync(options.cacheDir, { recursive: true });
  mkdirSync(options.outDir, { recursive: true });

  const external = options.selfContained ? [] : [...ZOD_EXTERNAL];
  const prepStart = performance.now();
  const deps = await prepareExtensionDeps(
    entries.map((e) => e.entryPath),
    {
      cacheDir: options.cacheDir,
      external,
      env: options.env,
    },
  );
  const prepMs = performance.now() - prepStart;

  const loaded: LoadedEntry[] = [];
  const failures: LoadFailure[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const safeName = `${i}_${entry.relLabel.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
    const bundlePath = join(options.outDir, `${safeName}.mjs`);

    let bundleCode = "";
    let buildMs = 0;
    try {
      const t0 = performance.now();
      const res = await Bun.build({
        entrypoints: [entry.entryPath],
        target: "bun",
        format: "esm",
        external,
        plugins: [
          createDenoImportsPlugin({
            cacheDir: deps.cacheDir,
            aliases: deps.aliases,
            external,
          }),
        ],
      });
      buildMs = performance.now() - t0;
      if (!res.success) {
        const msg = res.logs.map((l) => l.message).join("; ");
        throw new Error(`Bun.build failed: ${msg}`);
      }
      bundleCode = await res.outputs[0]!.text();
    } catch (err) {
      failures.push({
        label: entry.relLabel,
        extensionName: entry.extensionName,
        entryPath: entry.entryPath,
        stage: "bundle",
        error: String((err as Error)?.message ?? err),
      });
      continue;
    }

    try {
      const code = options.selfContained ? bundleCode : rewriteZodImports(bundleCode);
      writeFileSync(bundlePath, code, "utf8");
      const t0 = performance.now();
      const mod = (await import(`${bundlePath}?t=${Date.now()}_${i}`)) as Record<string, unknown>;
      const loadMs = performance.now() - t0;
      const contract = validateContract(entry.kind, mod);
      loaded.push({
        ...entry,
        resolvedKind: contract.kind,
        exportKey: contract.exportKey,
        buildMs,
        loadMs,
        bundleBytes: code.length,
        bundlePath,
        mod,
        primary: contract.primary,
        exportedType: contract.exportedType,
        methods: contract.methods,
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

  return { specifiers: deps.specifiers, prepMs, loaded, failures };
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

function makeLogger(prefix: string, logs: string[]) {
  const emit = (level: string) => (msg: string, props?: unknown) => {
    logs.push(`[${level}] ${prefix}: ${msg}${props !== undefined ? " " + JSON.stringify(props) : ""}`);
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
      makeLogger(bindings ? `${prefix}(${JSON.stringify(bindings)})` : prefix, logs),
  };
  return logger;
}

interface ZodLike {
  parse(input: unknown): unknown;
}

function isZodLike(v: unknown): v is ZodLike {
  return typeof v === "object" && v !== null && typeof (v as { parse?: unknown }).parse === "function";
}

export interface RunModelMethodOptions {
  globalArgs?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  modelId?: string;
  repoDir?: string;
}

/**
 * Executes a single method on a loaded Swamp model/behavior with an in-memory
 * Swamp context (logger, writeResource, createFileWriter, extensionFile,
 * dataRepository).
 */
export async function runModelMethod(
  entry: LoadedEntry,
  methodName: string,
  options: RunModelMethodOptions = {},
): Promise<MethodRunResult> {
  if (entry.resolvedKind !== "model") {
    throw new Error(`Cannot run method "${methodName}" on ${entry.resolvedKind} "${entry.exportedType}"`);
  }
  const methods = (entry.primary.methods ?? {}) as Record<
    string,
    { arguments?: unknown; execute?: (args: unknown, ctx: unknown) => Promise<unknown> | unknown }
  >;
  const method = methods[methodName];
  if (!method || typeof method.execute !== "function") {
    throw new Error(
      `Model "${entry.exportedType}" has no method "${methodName}". Available: ${Object.keys(methods).join(", ")}`,
    );
  }

  const rawGlobalArgs = options.globalArgs ?? {};
  const globalArgs = isZodLike(entry.primary.globalArguments)
    ? entry.primary.globalArguments.parse(rawGlobalArgs)
    : rawGlobalArgs;

  const rawInputs = options.inputs ?? {};
  const parsedInputs = isZodLike(method.arguments)
    ? method.arguments.parse(rawInputs)
    : rawInputs;

  const logs: string[] = [];
  const resources: RecordedResource[] = [];
  const files: RecordedFile[] = [];
  const stored = new Map<string, Uint8Array>();
  const modelId = options.modelId ?? "runner-instance";
  const encoder = new TextEncoder();

  const ctx = {
    globalArgs,
    logger: makeLogger(entry.exportedType, logs),
    modelType: entry.exportedType,
    modelId,
    repoDir: options.repoDir ?? entry.extensionDir,
    extensionFile: async (relPath: string): Promise<string> => {
      const base = entry.filesDir ?? entry.extensionDir;
      const candidate = resolve(base, relPath);
      if (existsSync(candidate)) return readFileSync(candidate, "utf8");
      const alt = resolve(entry.extensionDir, relPath);
      if (existsSync(alt)) return readFileSync(alt, "utf8");
      throw new Error(`extensionFile("${relPath}") not found under ${base}`);
    },
    writeResource: async (specName: string, instanceName: string, data: unknown) => {
      const version = String(resources.filter((r) => r.specName === specName && r.instanceName === instanceName).length + 1);
      const rec: RecordedResource = { specName, instanceName, version, data };
      resources.push(rec);
      stored.set(`${entry.exportedType}:${modelId}:${instanceName}:${version}`, encoder.encode(JSON.stringify(data)));
      stored.set(`${entry.exportedType}:${modelId}:${instanceName}:latest`, encoder.encode(JSON.stringify(data)));
      return { specName, name: instanceName, version, data };
    },
    createFileWriter: (fileSpec: string, label: string, overrides?: { tags?: Record<string, string> }) => {
      const chunks: string[] = [];
      return {
        writeLine: async (line: string) => {
          chunks.push(line);
        },
        writeText: async (text: string) => {
          chunks.push(text);
          files.push({ fileSpec, label, content: text, tags: overrides?.tags });
          return { name: label, version: "1" };
        },
        writeBytes: async (bytes: Uint8Array) => {
          files.push({ fileSpec, label, content: `<${bytes.length} bytes>`, tags: overrides?.tags });
          return { name: label, version: "1" };
        },
        finalize: async () => {
          files.push({ fileSpec, label, content: chunks.join("\n"), tags: overrides?.tags });
        },
      };
    },
    dataRepository: {
      findByName: async (type: string, id: string, name: string, version?: number) => {
        const key = `${type}:${id}:${name}:${version ?? "latest"}`;
        const bytes = stored.get(key);
        if (!bytes) return null;
        return { content: bytes, attributes: JSON.parse(new TextDecoder().decode(bytes)) };
      },
      getContent: async (type: string, id: string, name: string, version?: string) => {
        return stored.get(`${type}:${id}:${name}:${version ?? "latest"}`) ?? null;
      },
      delete: async (type: string, id: string, name: string, version?: number) => {
        stored.delete(`${type}:${id}:${name}:${version ?? "latest"}`);
      },
    },
  };

  const t0 = performance.now();
  const returnValue = await method.execute(parsedInputs, ctx);
  const durationMs = performance.now() - t0;

  return {
    modelType: entry.exportedType,
    methodName,
    durationMs,
    returnValue,
    resources,
    files,
    logs,
  };
}
