/**
 * `prefetchRemote`: warms the remote module cache for a set of URLs and
 * everything they import, so later builds and runs can use
 * `allowRemote: "cache-only"` (or simply never wait on the network).
 */

import { readFileSync } from "node:fs";
import { createRemoteCache, REMOTE_URL, type RemoteCacheEntry, type RemoteModuleCache } from "./remote.ts";
import { createDenoResolver, type DenoImportsOptions, DenoResolveError } from "./resolver.ts";
import { scanImportedSpecifiers } from "./rewrite.ts";
import { parsePackageSpecifier } from "./specifiers.ts";

export interface PrefetchRemoteOptions extends DenoImportsOptions {
  /**
   * Use this cache instead of one built from the options. Its mode decides
   * whether misses are fetched.
   */
  cache?: RemoteModuleCache;
}

export interface PrefetchRemoteResult {
  /** Every remote module of the graph, one entry per final URL, in visit order. */
  modules: RemoteCacheEntry[];
  /** Requested URLs this call fetched over the network (always empty with `options.cache`). */
  fetched: string[];
  /**
   * `npm:` / `jsr:` packages imported by remote modules, inline (as written)
   * or through an import map (its target), sorted: pass them to
   * `prepareExtensionDeps(entries, { specifiers })`.
   */
  packages: string[];
  /** Non-remote imports of remote modules that could not be resolved yet (e.g. packages not installed). */
  unresolved: { specifier: string; importer: string; message: string }[];
}

/**
 * Fetches (or verifies) `urls` and, recursively, the remote modules they
 * import: relative and absolute imports against each module's final URL,
 * http(s) imports, and import-map entries that point at URLs. Type-only
 * imports are skipped, as Bun skips them.
 *
 * Remote modules are enabled by default here (`allowRemote: true`); pass
 * `allowRemote: "cache-only"` to check that the cache already holds the whole
 * graph. A fetch failure or cache miss rejects with a `RemoteModuleError`.
 * Accepts the `remote` list of `scanExtensionGraph()` directly.
 */
export async function prefetchRemote(
  urls: Iterable<string>,
  options: PrefetchRemoteOptions = {},
): Promise<PrefetchRemoteResult> {
  const fetched: string[] = [];
  const cache = options.cache ??
    createRemoteCache({ ...options, allowRemote: options.allowRemote ?? true }, undefined, {
      onFetch: (e) => fetched.push(e.url),
    });
  if (!cache) throw new DenoResolveError("prefetchRemote: remote imports are disabled (allowRemote: false)");
  const resolver = createDenoResolver({ ...options, external: [], remote: cache });

  const modules: RemoteCacheEntry[] = [];
  const packages = new Set<string>();
  const unresolved: PrefetchRemoteResult["unresolved"] = [];
  const seen = new Set<string>();

  const visit = async (entry: RemoteCacheEntry): Promise<void> => {
    if (seen.has(entry.path)) return;
    seen.add(entry.path);
    modules.push(entry);
    if (entry.loader === "json") return;
    let specifiers: Set<string>;
    try {
      specifiers = scanImportedSpecifiers(readFileSync(entry.path, "utf8"), entry.loader);
    } catch {
      return; // Bun reports the syntax error when the module is loaded.
    }
    await Promise.all([...specifiers].map(async (specifier) => {
      let path: string | undefined;
      try {
        // Packages are the installer's job: inline ones as written, mapped ones as their target.
        const p = resolver.packageFor(specifier, entry.path);
        if (p) {
          packages.add(
            parsePackageSpecifier(specifier)
              ? specifier
              : `${p.kind}:${p.name}${p.version ? `@${p.version}` : ""}${p.subpath}`,
          );
          return;
        }
        path = (await resolver.resolveAsync(specifier, entry.path))?.path;
      } catch (e) {
        if (!(e instanceof DenoResolveError)) throw e;
        unresolved.push({ specifier, importer: entry.finalUrl, message: e.message });
        return;
      }
      const next = path === undefined ? undefined : cache.entryForPath(path);
      if (next) await visit(next);
    }));
  };

  await Promise.all([...urls].map(async (url) => {
    if (!REMOTE_URL.test(url)) throw new DenoResolveError(`prefetchRemote: not an http(s) URL: ${url}`);
    await visit(await cache.load(url));
  }));
  return { modules, fetched, packages: [...packages].sort(), unresolved };
}
