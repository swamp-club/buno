/**
 * Version-isolated dependency cache for Deno extensions.
 *
 * `prepareExtensionDeps(entries, { cacheDir })` scans the extension's module
 * graph (scan.ts), gives every `npm:` / `jsr:` package an alias from
 * `aliasName()` (`npm:foo@1` → `__buno_npm_foo_1`), and installs them all
 * into one cache directory, so incompatible versions of one package live
 * side by side:
 *
 *   <cacheDir>/package.json        {"private": true, "dependencies": {alias: npmInstallTarget, name: …}}
 *   <cacheDir>/bunfig.toml         [install.scopes] "@jsr" = "https://npm.jsr.io"
 *   <cacheDir>/buno-aliases.json   {"aliases": {canonicalKey: alias}}
 *   <cacheDir>/node_modules/<alias>/…
 *
 * Each package is also a dependency under its own name, at one of the
 * versions the cache holds (see `primaryDependencies`): that is the copy
 * other packages' imports of it resolve to (react for react-dom's peer
 * dependency), and the resolver prefers it over the alias when the versions
 * match, so the extension and those packages share one instance, as in Deno.
 *
 * The alias map is merged with what the cache directory already holds, so
 * extensions sharing a cache keep each other's packages. `bun install` runs
 * only when the dependency set's hash differs from the last successful
 * install, or a package is missing from node_modules. The result plugs into
 * `createDenoImportsPlugin({ cacheDir, aliases })`; the plugin also reads
 * buno-aliases.json by itself when given only `cacheDir`.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { ensureBunfigScope, JSR_REGISTRY } from "./bunfig.ts";
import { isRecord, readTextIfExists, runBun, stableJson, writeIfChanged } from "./files.ts";
import { scanExtensionGraph, type ScanOptions } from "./scan.ts";
import {
  aliasName,
  canonicalKey,
  installName,
  npmInstallTarget,
  type PackageSpecifier,
  parsePackageSpecifier,
} from "./specifiers.ts";

export interface PrepareExtensionDepsOptions extends ScanOptions {
  /** The managed cache directory (created if missing). Relative paths are resolved from the working directory. */
  cacheDir: string;
  /** Run `bun install` when needed (default true). False only writes the manifests. */
  install?: boolean;
  /** Registry for the `@jsr` scope, used when bunfig.toml has no `@jsr` entry yet. Default https://npm.jsr.io. */
  jsrRegistry?: string;
  /** Extra environment for `bun install` (e.g. `NPM_CONFIG_REGISTRY`, `BUN_INSTALL_CACHE_DIR`). */
  env?: Record<string, string | undefined>;
  /** The bun executable. Default `process.execPath` (a compiled binary runs as bun through `BUN_BE_BUN=1`). */
  bunPath?: string;
  /** How long to wait for another process installing into the same cache directory. Default 10 minutes. */
  lockTimeoutMs?: number;
  /**
   * More `npm:` / `jsr:` specifiers to install with the extension's own, for
   * example `prefetchRemote()`'s `packages` (the imports of remote modules,
   * which the local scan cannot see). Subpaths are ignored.
   */
  specifiers?: string[];
}

export interface PreparedExtensionDeps {
  /** Absolute cache directory. */
  cacheDir: string;
  /** The cache's whole alias map (`canonicalKey` → alias), this extension's packages included. */
  aliases: Record<string, string>;
  /** True when this call ran `bun install`; false on the cache-hit fast path or with `install: false`. */
  installed: boolean;
  /** This extension's packages, as canonical keys (sorted). */
  specifiers: string[];
  /** http(s) modules the extension imports (for prefetching; not fetched here). */
  remote: string[];
}

export const ALIAS_MANIFEST = "buno-aliases.json";
/** Hash of the dependency set of the last successful install. */
export const INSTALL_STATE = ".buno-install-state.json";
const LOCK_DIR = ".buno-install.lock";

/** Reads `<cacheDir>/buno-aliases.json`'s alias map ({} when absent). */
export function readAliasManifest(cacheDir: string): Record<string, string> {
  const text = readTextIfExists(join(cacheDir, ALIAS_MANIFEST));
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${join(cacheDir, ALIAS_MANIFEST)}: ${(e as Error).message}`);
  }
  const out: Record<string, string> = {};
  const aliases = isRecord(parsed) ? parsed.aliases : undefined;
  if (isRecord(aliases)) { for (const [k, v] of Object.entries(aliases)) if (typeof v === "string") out[k] = v; }
  return out;
}

function sortedRecord(r: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(r).sort()) out[k] = r[k]!;
  return out;
}

// Same-process callers sharing a cache directory run one at a time.
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => {});
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** How often a lock owner refreshes its pid file's mtime. */
const LOCK_HEARTBEAT_MS = 5_000;
/** A lock whose pid file has not been refreshed for this long is stale, whatever its pid. */
const LOCK_STALE_MS = 30_000;

/**
 * Errors Windows reports for a lock directory another process is removing
 * or has just created, which on POSIX would be EEXIST or nothing: a
 * directory opened for deletion (RemoveDirectory has not finished) makes
 * mkdir, and opening or deleting files in it, fail with access denied.
 */
const WINDOWS_TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

function windowsTransient(e: unknown): boolean {
  return process.platform === "win32" && WINDOWS_TRANSIENT.has((e as NodeJS.ErrnoException).code ?? "");
}

/** mkdir as a try-lock: false when the directory exists or (Windows) is being removed or created. */
function tryMkdir(path: string): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST" || windowsTransient(e)) return false;
    throw e;
  }
}

/** rmSync, retried while Windows reports the directory busy (another process has a file in it open). */
function removeDir(path: string): void {
  for (let attempt = 0;; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (e) {
      if (!windowsTransient(e) || attempt >= 50) throw e;
      Bun.sleepSync(10);
    }
  }
}

function removeDirQuietly(path: string): void {
  try {
    removeDir(path);
  } catch {
    // Left for stale-lock detection.
  }
}

/** A lock's pid file, or undefined when it is missing or (after retrying while Windows reports it busy) unreadable. */
function readTextIfExistsQuietly(path: string): string | undefined {
  for (let attempt = 0;; attempt++) {
    try {
      return readTextIfExists(path);
    } catch (e) {
      if (!windowsTransient(e) || attempt >= 50) return undefined;
      Bun.sleepSync(10);
    }
  }
}

function ageMs(path: string): number | undefined {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Whether the lock directory `lock` is stale, and the pid file content that
 * judgement was based on (to re-check it before taking the lock over). The
 * owner is gone when its pid is dead, or when it stopped refreshing the pid
 * file: that also covers a pid that is alive but not the owner (pid 1 in a
 * restarted container, our own pid reused after a crash, another host on a
 * shared volume). A pid says nothing about a process on another host (the
 * pid file's third field; a container has its own pid namespace too), so an
 * owner there is judged by the heartbeat alone. A missing or unreadable pid
 * file (the owner is between mkdir and write) counts by the lock directory's
 * age.
 */
function lockState(lock: string): { stale: boolean; content: string | undefined } {
  const pidFile = join(lock, "pid");
  let content: string;
  try {
    content = readFileSync(pidFile, "utf8");
  } catch {
    const age = ageMs(lock);
    return { stale: age !== undefined && age > LOCK_STALE_MS, content: undefined };
  }
  const age = ageMs(pidFile) ?? 0;
  const [pidText, , host] = content.split(/\s+/);
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return { stale: age > LOCK_STALE_MS, content };
  const sameHost = host === undefined || host === "" || host === hostname();
  return { stale: (sameHost && !processAlive(pid)) || age > LOCK_STALE_MS, content };
}

/**
 * Removes the stale lock `lock` (judged on pid file `content`) unless
 * another waiter got there first; true when it removed it. Waiters take over
 * one at a time under a second mkdir lock and re-check the lock under it, so
 * a lock a faster waiter has just re-created is never removed.
 */
function takeOverStaleLock(lock: string, content: string | undefined): boolean {
  const guard = `${lock}.takeover`;
  if (!tryMkdir(guard)) {
    // A waiter that died inside the few milliseconds below leaves the guard behind.
    const age = ageMs(guard);
    if (age !== undefined && age > LOCK_STALE_MS) removeDir(guard);
    return false;
  }
  try {
    const now = lockState(lock);
    if (!now.stale || now.content !== content) return false;
    removeDir(lock);
    return true;
  } finally {
    removeDir(guard);
  }
}

/**
 * Runs `task` holding the cross-process install lock of `cacheDir`: a
 * directory holding the owner's pid, a random id and its host name, whose
 * mtime the owner refreshes while it holds it. Stale locks are taken over
 * (see `lockState`). Callers in one process must be serialized already
 * (`prepareExtensionDeps` queues them per cache directory). Exported for tests.
 */
export async function withInstallLock<T>(cacheDir: string, timeoutMs: number, task: () => Promise<T>): Promise<T> {
  const lock = join(cacheDir, LOCK_DIR);
  const pidFile = join(lock, "pid");
  const token = `${process.pid} ${randomUUID()} ${hostname()}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tryMkdir(lock)) {
      try {
        writeFileSync(pidFile, token);
        break;
      } catch (e) {
        // Windows: a stale-lock takeover that judged the directory before our
        // mkdir is removing it. Give it up and wait like any other contention.
        if (!windowsTransient(e)) throw e;
        if (readTextIfExistsQuietly(pidFile) === undefined) removeDirQuietly(lock);
      }
    }
    const state = lockState(lock);
    // Losing the takeover to another waiter is contention like any other: wait, do not spin.
    if (state.stale && takeOverStaleLock(lock, state.content)) continue;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the install lock ${lock}`);
    await Bun.sleep(50);
  }
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(pidFile, now, now);
    } catch {
      // Taken over (we stalled for too long); the release below leaves the new owner's lock alone.
    }
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
    if (readTextIfExistsQuietly(pidFile) === token) removeDir(lock);
  }
}

/**
 * The dependencies that install each package of the cache under its own
 * name (`"react": "npm:react@18.3.1"`, `"@jsr/std__path": "npm:@jsr/std__path@1"`),
 * next to the aliases: the copy other packages' imports of it resolve to.
 * When the cache holds several versions of a package, the version already
 * installed under its name keeps the slot, so a later extension does not
 * move an earlier one's shared copy; otherwise the first key wins.
 */
function primaryDependencies(aliases: Record<string, string>, existing: unknown): Record<string, string> {
  const targets = new Map<string, string[]>();
  for (const key of Object.keys(aliases)) {
    const p = parsePackageSpecifier(key)!;
    const name = installName(p);
    targets.set(name, [...(targets.get(name) ?? []), npmInstallTarget(p)]);
  }
  const out: Record<string, string> = {};
  for (const [name, list] of targets) {
    const had = isRecord(existing) ? existing[name] : undefined;
    out[name] = typeof had === "string" && list.includes(had) ? had : list[0]!;
  }
  return out;
}

/** Options of `installIntoCache` / `installPackages`: those of `prepareExtensionDeps` that are not about scanning. */
export type InstallOptions = Pick<
  PrepareExtensionDepsOptions,
  "cacheDir" | "install" | "jsrRegistry" | "env" | "bunPath" | "lockTimeoutMs"
>;

/** `{ canonicalKey: alias }` for the packages `specs` name (subpaths ignored). */
function wantedFor(specs: Iterable<string | PackageSpecifier>, caller: string): Record<string, string> {
  const wanted: Record<string, string> = {};
  for (const spec of specs) {
    const p = typeof spec === "string" ? parsePackageSpecifier(spec) : spec;
    if (!p) throw new Error(`${caller}: not an npm: or jsr: specifier: ${spec}`);
    const pkg = { ...p, subpath: "" };
    wanted[canonicalKey(pkg)] = aliasName(pkg);
  }
  return wanted;
}

/**
 * Merges `wanted` (`canonicalKey` → alias) into `cacheDir`'s alias map,
 * writes the cache's package.json / bunfig.toml / buno-aliases.json, and runs
 * `bun install` when the dependency set changed: one caller at a time per
 * cache directory, in this process and across processes.
 */
async function installIntoCache(
  wanted: Record<string, string>,
  options: InstallOptions,
): Promise<{ cacheDir: string; aliases: Record<string, string>; installed: boolean }> {
  const cacheDir = resolve(options.cacheDir);
  return await serialize(cacheDir, async () => {
    mkdirSync(cacheDir, { recursive: true });
    return await withInstallLock(cacheDir, options.lockTimeoutMs ?? 600_000, async () => {
      const aliases = sortedRecord({ ...readAliasManifest(cacheDir), ...wanted });
      const dependencies: Record<string, string> = {};
      for (const [key, alias] of Object.entries(aliases)) {
        const p = parsePackageSpecifier(key);
        if (!p) throw new Error(`${join(cacheDir, ALIAS_MANIFEST)}: invalid key "${key}"`);
        dependencies[alias] = npmInstallTarget(p);
      }

      const pkgPath = join(cacheDir, "package.json");
      const existing = readTextIfExists(pkgPath);
      let pkg: Record<string, unknown> = {};
      if (existing !== undefined) {
        try {
          const parsed = JSON.parse(existing) as unknown;
          if (isRecord(parsed)) pkg = parsed;
        } catch {
          // A broken managed package.json is replaced.
        }
      }
      const primaries = primaryDependencies(aliases, pkg.dependencies);
      pkg = { private: true, ...pkg, dependencies: sortedRecord({ ...dependencies, ...primaries }) };
      writeIfChanged(pkgPath, stableJson(pkg));

      const bunfigPath = join(cacheDir, "bunfig.toml");
      const bunfig = ensureBunfigScope(readTextIfExists(bunfigPath), "@jsr", options.jsrRegistry ?? JSR_REGISTRY);
      writeIfChanged(bunfigPath, bunfig);

      const hash = createHash("sha256").update(JSON.stringify({ dependencies: pkg.dependencies, bunfig })).digest(
        "hex",
      );

      // The manifest is written only after a successful install (or with install: false), so a
      // failed install leaves the previous alias map in place.
      let installed = false;
      if (options.install !== false && Object.keys(aliases).length > 0) {
        const statePath = join(cacheDir, INSTALL_STATE);
        let lastHash: unknown;
        try {
          lastHash = (JSON.parse(readTextIfExists(statePath) ?? "{}") as { hash?: unknown }).hash;
        } catch {
          lastHash = undefined;
        }
        const complete = [...Object.values(aliases), ...Object.keys(primaries)].every((a) =>
          existsSync(join(cacheDir, "node_modules", a, "package.json"))
        );
        if (lastHash !== hash || !complete) {
          const r = await runBun(["install", "--no-progress"], cacheDir, {
            bunPath: options.bunPath,
            env: options.env,
          });
          if (r.code !== 0) {
            throw new Error(`bun install failed in ${cacheDir} (exit ${r.code}):\n${(r.stderr || r.stdout).trim()}`);
          }
          installed = true;
          writeIfChanged(statePath, stableJson({ hash }));
        }
      }
      writeIfChanged(join(cacheDir, ALIAS_MANIFEST), stableJson({ aliases }));
      return { cacheDir, aliases, installed };
    });
  });
}

/**
 * Scans `entries`, merges their packages into `cacheDir`'s alias map,
 * writes the cache's package.json / bunfig.toml / buno-aliases.json, and
 * runs `bun install` when the dependency set changed.
 */
export async function prepareExtensionDeps(
  entries: string | string[],
  options: PrepareExtensionDepsOptions,
): Promise<PreparedExtensionDeps> {
  const graph = scanExtensionGraph(entries, options);
  const wanted: Record<string, string> = {};
  for (const p of graph.packages) wanted[p.key] = aliasName(p.package);
  Object.assign(wanted, wantedFor(options.specifiers ?? [], "prepareExtensionDeps"));
  const specifiers = Object.keys(wanted).sort();
  const r = await installIntoCache(wanted, options);
  return { ...r, specifiers, remote: graph.remote };
}

/**
 * Installs the `npm:` / `jsr:` packages `specs` name (subpaths ignored) into
 * the cache `cacheDir`, merged with what it already holds, as
 * `prepareExtensionDeps` does for a scanned module graph. The import plugin
 * uses it for packages an import only names at run time.
 */
export async function installPackages(
  specs: Iterable<string | PackageSpecifier>,
  options: InstallOptions,
): Promise<{ cacheDir: string; aliases: Record<string, string>; installed: boolean; specifiers: string[] }> {
  const wanted = wantedFor(specs, "installPackages");
  const r = await installIntoCache(wanted, options);
  return { ...r, specifiers: Object.keys(wanted).sort() };
}
