/**
 * Remote (`http:` / `https:`) module support for `buno/imports`: an on-disk
 * cache of fetched modules, keyed by URL, that plugs into the resolver as
 * its `RemoteModuleHandler`.
 *
 * Layout of the cache directory (flat):
 * - `<sha256(url)>.meta.json`: `RemoteCacheMeta` for every requested URL
 *   (and for the final URL of a redirect).
 * - `<sha256(finalUrl)>.<ext>`: the body, named after the final
 *   (redirected) URL with an extension matching its loader, so Bun loads the
 *   file right and two URLs that redirect to the same place share one
 *   module, as in Deno.
 *
 * Files are written to a temporary name and renamed into place, body
 * first, so a metadata file always points at a complete body. A cached URL
 * is never fetched again (Deno's behavior without `--reload`); delete the
 * directory to refresh it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DenoImportsOptions, MaybePromise, RemoteModuleHandler } from "./resolver.ts";

/** The Bun loader a remote module is loaded with. */
export type RemoteLoader = "ts" | "tsx" | "js" | "jsx" | "json";

/** `"fetch"`: fetch on a cache miss. `"cache-only"`: a miss is an error. */
export type RemoteMode = "fetch" | "cache-only";

/** Contents of `<sha256(url)>.meta.json`. */
export interface RemoteCacheMeta {
  /** The requested URL (without its fragment). */
  url: string;
  /** The URL after redirects; relative imports resolve against it. */
  finalUrl: string;
  /** HTTP status of the final response. */
  status: number;
  /** The final response's `Content-Type`, if any. */
  contentType: string | undefined;
  loader: RemoteLoader;
  /** Body file name, relative to the cache directory. */
  file: string;
  /** ISO timestamp of the fetch. */
  fetchedAt: string;
}

export interface RemoteCacheEntry extends RemoteCacheMeta {
  /** Absolute path of the body file. */
  path: string;
}

export interface RemoteModuleCacheOptions {
  /** Cache directory (created on demand). */
  dir: string;
  /** Default `"fetch"`. */
  mode?: RemoteMode;
  /** Per-request timeout. Default 30 000 ms. */
  fetchTimeoutMs?: number;
  /** Most requests in flight at once. Default 16. */
  maxConcurrentFetches?: number;
  /** Called after each module fetched over the network has been cached. */
  onFetch?: (entry: RemoteCacheEntry) => void;
}

/** A remote module that could not be fetched, was not cached, or is not a module. */
export class RemoteModuleError extends Error {
  override name = "RemoteModuleError";
}

export const REMOTE_URL = /^https?:\/\//i;
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

const BODY_FILE = /^([0-9a-f]{64})\.(?:ts|tsx|mjs|jsx|json)$/;
const EXTENSIONS: Record<RemoteLoader, string> = { ts: ".ts", tsx: ".tsx", js: ".mjs", jsx: ".jsx", json: ".json" };

/** The URL a cache entry is keyed by: parsed, without its fragment. */
export function normalizeRemoteUrl(url: string): string {
  const u = new URL(url);
  u.hash = "";
  return u.href;
}

/** sha256 hex of the normalized URL. */
export function remoteCacheKey(url: string): string {
  return createHash("sha256").update(normalizeRemoteUrl(url)).digest("hex");
}

/** The per-user `buno` cache directory under the OS cache directory. */
function userCacheDir(env: Record<string, string | undefined>): string {
  let base: string;
  if (process.platform === "win32") base = env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  else if (process.platform === "darwin") base = join(homedir(), "Library", "Caches");
  else base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "buno");
}

/** Where remote modules are cached when no `remoteCacheDir` is given (a per-user cache, like DENO_DIR). */
export function defaultRemoteCacheDir(env: Record<string, string | undefined> = process.env): string {
  return join(userCacheDir(env), "remote");
}

/**
 * Where packages an import names only at run time are installed when no
 * `cacheDir` is given (`packageCacheDir`): a per-user cache, like DENO_DIR's npm cache.
 */
export function defaultPackageCacheDir(env: Record<string, string | undefined> = process.env): string {
  return join(userCacheDir(env), "npm");
}

/**
 * How options load remote modules: `"cache-only"` for `allowRemote:
 * "cache-only"`, undefined (none) for `allowRemote: false`, and otherwise
 * `"fetch"`. Remote modules are on by default, as in Deno.
 */
export function remoteModeFor(options: DenoImportsOptions): RemoteMode | undefined {
  const allow = options.allowRemote;
  if (allow === "cache-only") return "cache-only";
  if (allow === false) return undefined;
  return "fetch";
}

/** The final path segment's extension(s), lowercased: `.ts`, `.d.ts`, or "". */
function urlExtension(url: string): { ext: string; dts: boolean } {
  let path: string;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    path = url.toLowerCase();
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot);
  return { ext, dts: /\.d\.[cm]?ts$/.test(name) };
}

/** Deno's `MediaType::from_specifier` (extension only), mapped to a Bun loader. */
function loaderFromExtension(url: string): RemoteLoader | undefined {
  switch (urlExtension(url).ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "ts";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "js";
    case ".jsx":
      return "jsx";
    case ".json":
      return "json";
    default:
      return undefined;
  }
}

/** Deno's `map_js_like_extension`: the extension refines a JS/TS content type. */
function mapJsLike(url: string, fallback: "ts" | "js"): RemoteLoader {
  const { ext, dts } = urlExtension(url);
  switch (ext) {
    case ".jsx":
      return "jsx";
    case ".tsx":
      return "tsx";
    case ".mjs":
    case ".cjs":
      return "js";
    case ".ts":
    case ".mts":
    case ".cts":
      // A `.ts` path served as JavaScript was transpiled by the server
      // (unless it is a declaration file).
      return fallback === "js" && !dts ? "js" : "ts";
    default:
      return fallback;
  }
}

/**
 * The loader for a remote module, following Deno's media-type rules: the
 * `Content-Type` (parameters ignored) decides, refined by the final URL's
 * extension for JS/TS types; `text/plain`, `application/octet-stream` and a
 * missing header fall back to the extension. Undefined when Deno would
 * reject the module as an unknown media type (`text/html`, no extension).
 */
export function remoteLoaderFor(contentType: string | null | undefined, url: string): RemoteLoader | undefined {
  if (contentType === null || contentType === undefined || contentType.trim() === "") return loaderFromExtension(url);
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  switch (type) {
    case "application/typescript":
    case "text/typescript":
    case "video/vnd.dlna.mpeg-tts":
    case "video/mp2t":
    case "application/x-typescript":
      return mapJsLike(url, "ts");
    case "application/javascript":
    case "text/javascript":
    case "application/ecmascript":
    case "text/ecmascript":
    case "application/x-javascript":
    case "application/node":
      return mapJsLike(url, "js");
    case "text/jscript":
    case "text/jsx":
      return "jsx";
    case "text/tsx":
      return "tsx";
    case "application/json":
    case "text/json":
      return "json";
    case "text/plain":
    case "application/octet-stream":
      return loaderFromExtension(url);
    default:
      return undefined;
  }
}

function writeAtomic(file: string, data: string | Uint8Array): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw e;
  }
}

function then<T, U>(v: MaybePromise<T>, f: (t: T) => U): MaybePromise<U> {
  return v instanceof Promise ? v.then(f) : f(v);
}

/**
 * `path`'s real path; for a path that does not exist (yet), the real path of
 * its nearest existing ancestor joined with the rest.
 */
function realPathOf(path: string): string {
  let rest = "";
  for (let p = path;;) {
    try {
      const real = realpathSync(p);
      return rest ? join(real, rest) : real;
    } catch {
      const parent = dirname(p);
      if (parent === p) return path;
      rest = rest ? join(basename(p), rest) : basename(p);
      p = parent;
    }
  }
}

/** The on-disk remote module cache; also the resolver's `RemoteModuleHandler`. */
export class RemoteModuleCache implements RemoteModuleHandler {
  readonly dir: string;
  readonly mode: RemoteMode;
  readonly fetchTimeoutMs: number;
  /** `dir` and its real path (Bun may report either for a cached file). */
  readonly dirs: readonly string[];
  readonly #maxConcurrent: number;
  readonly #onFetch: ((entry: RemoteCacheEntry) => void) | undefined;
  readonly #entries = new Map<string, RemoteCacheEntry>();
  readonly #byPath = new Map<string, RemoteCacheEntry>();
  readonly #inflight = new Map<string, Promise<RemoteCacheEntry>>();
  #active = 0;
  readonly #queue: (() => void)[] = [];

  constructor(options: RemoteModuleCacheOptions) {
    this.dir = resolve(options.dir);
    this.mode = options.mode ?? "fetch";
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.#maxConcurrent = Math.max(1, options.maxConcurrentFetches ?? 16);
    this.#onFetch = options.onFetch;
    // Remote modules are on by default, so every plugin and resolver builds
    // a cache: one that cannot be created now (an unwritable home directory)
    // must not stop a program that imports nothing remote. The first fetch
    // creates it, or reports why it cannot.
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      // created, or reported, when a module is first written
    }
    const real = realPathOf(this.dir);
    this.dirs = real === this.dir ? [this.dir] : [this.dir, real];
  }

  /** The cached entry for `url`, or undefined. Never fetches. */
  lookup(url: string): RemoteCacheEntry | undefined {
    const key = normalizeRemoteUrl(url);
    const known = this.#entries.get(key);
    if (known) return known;
    const metaFile = join(this.dir, `${remoteCacheKey(key)}.meta.json`);
    let meta: RemoteCacheMeta;
    try {
      meta = JSON.parse(readFileSync(metaFile, "utf8")) as RemoteCacheMeta;
    } catch {
      return undefined;
    }
    if (typeof meta.file !== "string" || basename(meta.file) !== meta.file || !BODY_FILE.test(meta.file)) {
      return undefined;
    }
    const path = join(this.dir, meta.file);
    if (!existsSync(path)) return undefined;
    const entry: RemoteCacheEntry = { ...meta, path };
    this.#entries.set(key, entry);
    return entry;
  }

  /**
   * The entry for `url`: synchronous when cached, otherwise a fetch
   * (`"fetch"` mode) or a `RemoteModuleError` (`"cache-only"`).
   */
  load(url: string): MaybePromise<RemoteCacheEntry> {
    const key = normalizeRemoteUrl(url);
    const hit = this.lookup(key);
    if (hit) return hit;
    if (this.mode === "cache-only") {
      throw new RemoteModuleError(
        `Cannot load ${key}: it is not in the remote module cache (${this.dir}) and fetching is disabled ` +
          `(allowRemote: "cache-only")`,
      );
    }
    let p = this.#inflight.get(key);
    if (!p) {
      p = this.#fetch(key).finally(() => this.#inflight.delete(key));
      this.#inflight.set(key, p);
    }
    return p;
  }

  /** `RemoteModuleHandler`: the cached body file for `url`. */
  resolveUrl(url: string): MaybePromise<string> {
    return then(this.load(url), (e) => e.path);
  }

  /** The cache entry a body file belongs to (its final URL's entry), or undefined for other paths. */
  entryForPath(path: string): RemoteCacheEntry | undefined {
    const m = BODY_FILE.exec(basename(path));
    if (!m) return undefined;
    const known = this.#byPath.get(path);
    if (known) return known;
    if (!this.dirs.includes(dirname(resolve(path)))) return undefined;
    let meta: RemoteCacheMeta;
    try {
      meta = JSON.parse(readFileSync(join(this.dir, `${m[1]}.meta.json`), "utf8")) as RemoteCacheMeta;
    } catch {
      return undefined;
    }
    const entry = typeof meta.url === "string" ? this.lookup(meta.url) : undefined;
    if (entry) this.#byPath.set(path, entry);
    return entry;
  }

  /** `RemoteModuleHandler`: the URL relative imports of a cached body file resolve against. */
  urlForPath(path: string): string | undefined {
    return this.entryForPath(path)?.finalUrl;
  }

  async #slot<T>(f: () => Promise<T>): Promise<T> {
    // A finished request hands its slot to the first waiter, so a request that
    // arrives before that waiter resumes cannot take it as well.
    if (this.#active >= this.#maxConcurrent) await new Promise<void>((r) => this.#queue.push(r));
    else this.#active++;
    try {
      return await f();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#active--;
    }
  }

  async #fetch(url: string): Promise<RemoteCacheEntry> {
    const { response, body } = await this.#slot(async () => {
      let response: Response;
      try {
        response = await fetch(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(this.fetchTimeoutMs),
          headers: { accept: "application/typescript, application/javascript, application/json;q=0.9, */*;q=0.8" },
        });
      } catch (e) {
        const err = e as Error;
        if (err.name === "TimeoutError" || err.name === "AbortError") {
          throw new RemoteModuleError(`Fetching ${url} timed out after ${this.fetchTimeoutMs} ms`);
        }
        // The patched `fetch` (`globals/fetch.ts`) gives the reason in `cause`.
        const reason = err.message === "fetch failed" && err.cause instanceof Error ? err.cause.message : err.message;
        throw new RemoteModuleError(`Fetching ${url} failed: ${reason}`);
      }
      const finalUrl = response.url || url;
      if (!response.ok) {
        const via = finalUrl !== url ? ` (redirected to ${finalUrl})` : "";
        const status = `${response.status} ${response.statusText}`.trim();
        throw new RemoteModuleError(`Fetching ${url}${via} failed: HTTP ${status}`);
      }
      let body: Uint8Array;
      try {
        body = new Uint8Array(await response.arrayBuffer());
      } catch (e) {
        const err = e as Error;
        const what = err.name === "TimeoutError" || err.name === "AbortError"
          ? `timed out after ${this.fetchTimeoutMs} ms`
          : `failed: ${err.message}`;
        throw new RemoteModuleError(`Reading ${url} ${what}`);
      }
      return { response, body };
    });

    const finalUrl = normalizeRemoteUrl(response.url || url);
    const contentType = response.headers.get("content-type") ?? undefined;
    const loader = remoteLoaderFor(contentType, finalUrl);
    if (!loader) {
      throw new RemoteModuleError(
        `${url}${finalUrl !== url ? ` (redirected to ${finalUrl})` : ""} is not a JavaScript, TypeScript or JSON ` +
          `module (Content-Type: ${contentType ?? "none"})`,
      );
    }
    mkdirSync(this.dir, { recursive: true });
    const file = `${remoteCacheKey(finalUrl)}${EXTENSIONS[loader]}`;
    writeAtomic(join(this.dir, file), body);
    const base = { finalUrl, status: response.status, contentType, loader, file, fetchedAt: new Date().toISOString() };
    const write = (u: string): RemoteCacheEntry => {
      const meta: RemoteCacheMeta = { url: u, ...base };
      writeAtomic(join(this.dir, `${remoteCacheKey(u)}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
      const entry = { ...meta, path: join(this.dir, file) };
      this.#entries.set(u, entry);
      return entry;
    };
    if (finalUrl !== url) write(finalUrl);
    const entry = write(url);
    this.#onFetch?.(entry);
    return entry;
  }
}

/**
 * The remote cache `options` ask for, or undefined when remote modules are
 * turned off (`allowRemote: false`, see `remoteModeFor`). A relative `remoteCacheDir` is resolved
 * against `baseDir` (default `options.root`, else the working directory).
 * `extra` adds cache options such as `onFetch`.
 */
export function createRemoteCache(
  options: DenoImportsOptions,
  baseDir: string = resolve(options.root ?? process.cwd()),
  extra: Omit<RemoteModuleCacheOptions, "dir" | "mode" | "fetchTimeoutMs"> = {},
): RemoteModuleCache | undefined {
  const mode = remoteModeFor(options);
  if (!mode) return undefined;
  const dir = options.remoteCacheDir === undefined ? defaultRemoteCacheDir() : resolve(baseDir, options.remoteCacheDir);
  return new RemoteModuleCache({ ...extra, dir, mode, fetchTimeoutMs: options.fetchTimeoutMs });
}
