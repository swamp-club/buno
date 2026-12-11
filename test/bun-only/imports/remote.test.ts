// The remote module cache (remote.ts), its resolver hook, and
// prefetchRemote, against a local Bun.serve fixture.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createDenoResolver,
  createRemoteCache,
  defaultRemoteCacheDir,
  prefetchRemote,
  prepareExtensionDeps,
  remoteCacheKey,
  remoteLoaderFor,
  remoteModeFor,
  RemoteModuleCache,
  RemoteModuleError,
  runtimeLoadFilter,
} from "../../../src/imports/mod.ts";
import { cache as aliasCache } from "./_fixtures.ts";
import { startRemoteServer, tempDir, writeRemoteProject } from "./_remote.ts";

const server = startRemoteServer();
const { base, hits } = server;
const dirs: string[] = [];
function freshDir(): string {
  const d = tempDir("buno-remote-cache-");
  dirs.push(d);
  return d;
}
afterAll(async () => {
  await server.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("remoteLoaderFor (Deno media types)", () => {
  test.each(
    [
      ["application/typescript", "https://x/mod", "ts"],
      ["text/typescript; charset=utf-8", "https://x/mod.ts", "ts"],
      ["video/vnd.dlna.mpeg-tts", "https://x/mod.ts", "ts"],
      ["video/mp2t", "https://x/mod.ts", "ts"],
      ["application/x-typescript", "https://x/a", "ts"],
      ["application/typescript", "https://x/a.tsx", "tsx"],
      ["application/typescript", "https://x/a.jsx", "jsx"],
      ["application/javascript", "https://x/a.ts", "js"], // transpiled by the server
      ["application/javascript", "https://x/a.d.ts", "ts"],
      ["application/javascript", "https://x/a", "js"],
      ["text/javascript", "https://x/a.mjs", "js"],
      ["application/ecmascript", "https://x/a", "js"],
      ["text/ecmascript", "https://x/a", "js"],
      ["application/x-javascript", "https://x/a", "js"],
      ["application/node", "https://x/a", "js"],
      ["text/jsx", "https://x/a", "jsx"],
      ["text/tsx", "https://x/a", "tsx"],
      ["application/json", "https://x/a", "json"],
      ["text/json", "https://x/a.ts", "json"],
      ["text/plain", "https://x/a.ts", "ts"],
      ["application/octet-stream", "https://x/a.tsx", "tsx"],
      ["application/octet-stream", "https://x/a.json?v=1", "json"],
      [undefined, "https://x/a.mts", "ts"],
      [undefined, "https://x/a.cjs", "js"],
      ["text/plain", "https://x/a", undefined],
      ["text/html", "https://x/a.ts", undefined],
      [undefined, "https://x/a", undefined],
    ] as const,
  )("%s %s → %s", (type, url, loader) => {
    expect(remoteLoaderFor(type, url)).toBe(loader);
  });
});

describe("options", () => {
  test("remote modules are fetched by default (as in Deno) unless allowRemote says otherwise", () => {
    expect(remoteModeFor({})).toBe("fetch");
    expect(remoteModeFor({ allowRemote: false })).toBeUndefined();
    expect(remoteModeFor({ allowRemote: false, remoteCacheDir: "/r" })).toBeUndefined();
    expect(remoteModeFor({ remoteCacheDir: "/r" })).toBe("fetch");
    expect(remoteModeFor({ allowRemote: true })).toBe("fetch");
    expect(remoteModeFor({ allowRemote: "cache-only" })).toBe("cache-only");
    expect(createRemoteCache({ allowRemote: false })).toBeUndefined();
    expect(createRemoteCache({})?.dir).toBe(defaultRemoteCacheDir());
  });

  test("a relative remoteCacheDir is relative to root; the default is a per-user cache", () => {
    const root = freshDir();
    expect(createRemoteCache({ root, remoteCacheDir: "rc" })?.dir).toBe(join(root, "rc"));
    expect(defaultRemoteCacheDir({ XDG_CACHE_HOME: "/xdg" })).toBe(
      process.platform === "linux" ? "/xdg/buno/remote" : defaultRemoteCacheDir({}),
    );
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a cache directory that cannot be created does not throw until a module is fetched",
    async () => {
      // Remote modules are on by default: an unwritable home must not stop a program that imports nothing remote.
      const ro = freshDir();
      chmodSync(ro, 0o555);
      try {
        const c = new RemoteModuleCache({ dir: join(ro, "buno/remote") });
        expect(c.dirs[0]).toBe(join(ro, "buno/remote"));
        expect(c.lookup(`${base}/mod.ts`)).toBeUndefined();
        await expect(Promise.resolve().then(() => c.load(`${base}/mod.ts`))).rejects.toThrow();
      } finally {
        chmodSync(ro, 0o755);
      }
    },
  );

  test("the runtime filter covers the cache directory even under node_modules", () => {
    // Absolute paths as Bun reports them on this platform (`D:\p\…` on Windows).
    const p = (path: string) => resolve(path);
    const dir = "/p/node_modules/.cache/buno-remote";
    const f = runtimeLoadFilter([p("/buno/src")], [p(dir)]);
    expect(f.test(p(`${dir}/${"a".repeat(64)}.ts`))).toBe(true);
    expect(f.test(p(`${dir}/${"a".repeat(64)}.mjs`))).toBe(true);
    expect(f.test(p(`${dir}/sub/x.ts`))).toBe(false);
    expect(f.test(p("/p/node_modules/pkg/index.js"))).toBe(false);
    expect(f.test(p("/p/src/main.ts"))).toBe(true);
    expect(f.test(p("/buno/src/x.ts"))).toBe(false);
  });
});

describe("RemoteModuleCache", () => {
  const dir = freshDir();
  const cache = new RemoteModuleCache({ dir });

  test("fetches TypeScript, JavaScript and JSON modules and writes body + metadata", async () => {
    const ts = await cache.load(`${base}/mod.ts`);
    expect(ts.loader).toBe("ts");
    expect(ts.path).toBe(join(dir, `${remoteCacheKey(`${base}/mod.ts`)}.ts`));
    expect(readFileSync(ts.path, "utf8")).toContain(`import { dep } from "./dep.ts";`);
    const meta = JSON.parse(readFileSync(join(dir, `${remoteCacheKey(`${base}/mod.ts`)}.meta.json`), "utf8"));
    expect(meta).toMatchObject({
      url: `${base}/mod.ts`,
      finalUrl: `${base}/mod.ts`,
      status: 200,
      contentType: "application/typescript; charset=utf-8",
      loader: "ts",
      file: `${remoteCacheKey(`${base}/mod.ts`)}.ts`,
    });
    expect(typeof meta.fetchedAt).toBe("string");

    const js = await cache.load(`${base}/lib.js`);
    expect(js.loader).toBe("js");
    expect(js.path.endsWith(".mjs")).toBe(true);
    const json = await cache.load(`${base}/data.json`);
    expect(json.loader).toBe("json");
    expect(JSON.parse(readFileSync(json.path, "utf8"))).toEqual({ json: true });
    const esm = await cache.load(`${base}/esm`);
    expect(esm.loader).toBe("js");
    // Nothing temporary is left behind.
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a redirect records the final URL, and both URLs share one body", async () => {
    const moved = await cache.load(`${base}/old/entry.ts`);
    expect(moved.url).toBe(`${base}/old/entry.ts`);
    expect(moved.finalUrl).toBe(`${base}/v2/entry.ts`);
    expect(moved.path).toBe(join(dir, `${remoteCacheKey(`${base}/v2/entry.ts`)}.ts`));
    expect(cache.urlForPath(moved.path)).toBe(`${base}/v2/entry.ts`);
    const before = hits.get("/v2/entry.ts");
    const direct = await cache.load(`${base}/v2/entry.ts`);
    expect(direct.path).toBe(moved.path);
    expect(hits.get("/v2/entry.ts")).toBe(before!);
  });

  test("relative imports of a redirected module resolve against the final URL", async () => {
    const r = createDenoResolver({ root: freshDir(), config: false, remote: cache });
    const moved = cache.lookup(`${base}/old/entry.ts`)!;
    const rel = await r.resolveAsync("./rel.ts", moved.path);
    expect(cache.urlForPath(rel!.path)).toBe(`${base}/v2/rel.ts`);
    expect(readFileSync(rel!.path, "utf8")).toContain("v2/rel");
    const abs = await r.resolveAsync("/abs/root.ts", moved.path);
    expect(cache.urlForPath(abs!.path)).toBe(`${base}/abs/root.ts`);
    expect(hits.get("/old/rel.ts")).toBeUndefined();
  });

  test("cached modules are reused, synchronously, by a new cache on the same directory", () => {
    const total = server.total();
    const again = new RemoteModuleCache({ dir });
    const hit = again.load(`${base}/mod.ts`);
    expect(hit).not.toBeInstanceOf(Promise);
    expect((hit as { loader: string }).loader).toBe("ts");
    expect(again.load(`${base}/old/entry.ts#frag`)).toMatchObject({ finalUrl: `${base}/v2/entry.ts` });
    expect(server.total()).toBe(total);
  });

  test("concurrent loads of one URL make one request", async () => {
    const c = new RemoteModuleCache({ dir: freshDir() });
    const before = hits.get("/dep.ts") ?? 0;
    const [a, b] = await Promise.all([c.load(`${base}/dep.ts`), c.load(`${base}/dep.ts`)]);
    expect(a.path).toBe(b.path);
    expect(hits.get("/dep.ts")).toBe(before + 1);
  });

  test("HTTP errors, non-module content types and timeouts fail with the URL", async () => {
    const c = new RemoteModuleCache({ dir: freshDir(), fetchTimeoutMs: 100 });
    await expect(Promise.resolve(c.load(`${base}/gone.ts`))).rejects.toThrow(
      `Fetching ${base}/gone.ts failed: HTTP 404`,
    );
    await expect(Promise.resolve(c.load(`${base}/page.html`))).rejects.toThrow(
      `${base}/page.html is not a JavaScript, TypeScript or JSON module (Content-Type: text/html)`,
    );
    await expect(Promise.resolve(c.load(`${base}/slow.ts`))).rejects.toThrow(
      `Fetching ${base}/slow.ts timed out after 100 ms`,
    );
    await Promise.resolve(c.load(`${base}/gone.ts`)).catch((e) => expect(e).toBeInstanceOf(RemoteModuleError));
    expect(c.lookup(`${base}/gone.ts`)).toBeUndefined();
  });
});

describe("resolver integration", () => {
  test("allowRemote builds the cache: http(s) specifiers resolve to cached bodies", async () => {
    const remoteCacheDir = freshDir();
    const r = createDenoResolver({ root: freshDir(), config: false, allowRemote: true, remoteCacheDir });
    const res = await r.resolveAsync(`${base}/dep.ts`, "/somewhere/main.ts");
    expect(res).toEqual({ path: join(remoteCacheDir, `${remoteCacheKey(`${base}/dep.ts`)}.ts`), external: false });
    // Cached now: the synchronous API answers.
    expect(r.resolve(`${base}/dep.ts`, "/somewhere/main.ts")).toEqual(res);
  });

  test("cache-only: hits resolve, misses fail with a clear error", async () => {
    const remoteCacheDir = freshDir();
    await new RemoteModuleCache({ dir: remoteCacheDir }).load(`${base}/dep.ts`);
    const r = createDenoResolver({ root: freshDir(), config: false, allowRemote: "cache-only", remoteCacheDir });
    expect(r.resolve(`${base}/dep.ts`, "/x/main.ts")?.path).toBe(
      join(remoteCacheDir, `${remoteCacheKey(`${base}/dep.ts`)}.ts`),
    );
    expect(() => r.resolve(`${base}/lib.js`, "/x/main.ts")).toThrow(
      `Cannot load ${base}/lib.js: it is not in the remote module cache (${remoteCacheDir}) and fetching is ` +
        `disabled (allowRemote: "cache-only")`,
    );
  });
});

describe("prefetchRemote", () => {
  test("warms the cache with the whole graph, then serves it offline in cache-only mode", async () => {
    const offline = startRemoteServer();
    const project = writeRemoteProject(offline.base);
    dirs.push(project);
    const remoteCacheDir = join(project, "remote-cache");
    const opts = { root: project, cacheDir: aliasCache, remoteCacheDir };

    const first = await prefetchRemote([`${offline.base}/mod.ts`, `${offline.base}/esm`], opts);
    expect(first.fetched.sort()).toEqual(
      ["/mod.ts", "/esm", "/dep.ts", "/lib.js", "/data.json", "/old/entry.ts", "/v2/rel.ts", "/abs/root.ts"]
        .map((p) => offline.base + p).sort(),
    );
    expect(first.modules.map((m) => m.finalUrl)).toContain(`${offline.base}/v2/entry.ts`);
    expect(first.modules.length).toBe(8);
    expect(first.packages).toEqual(["npm:isodep@1"]);
    expect(first.unresolved).toEqual([]);
    // Type-only imports are not fetched.
    expect(offline.hits.get("/types.ts")).toBeUndefined();
    expect(offline.hits.get("/old/rel.ts")).toBeUndefined();

    const total = offline.total();
    const second = await prefetchRemote([`${offline.base}/mod.ts`], opts);
    expect(second.fetched).toEqual([]);
    expect(second.modules.length).toBe(7);
    expect(offline.total()).toBe(total);

    await offline.stop();
    const verified = await prefetchRemote([`${offline.base}/mod.ts`], { ...opts, allowRemote: "cache-only" });
    expect(verified.modules.length).toBe(7);
    await expect(prefetchRemote([`${offline.base}/plain.ts`], { ...opts, allowRemote: "cache-only" })).rejects.toThrow(
      "not in the remote module cache",
    );
    // Fetch mode with the server gone: hits still work, a miss names the URL.
    await expect(prefetchRemote([`${offline.base}/plain.ts`], opts)).rejects.toThrow(
      `Fetching ${offline.base}/plain.ts`,
    );
  });

  test("reports inline and import-mapped npm:/jsr: imports, ready for prepareExtensionDeps", async () => {
    const pkgServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          'import a from "npm:inline-pkg@6";\nimport b from "mapped-pkg/sub";\nimport c from "jsr:@fix/remote@1";\n' +
            "export default [a, b, c];\n",
          { headers: { "content-type": "application/typescript" } },
        ),
    });
    try {
      const root = freshDir();
      writeFileSync(join(root, "deno.json"), JSON.stringify({ imports: { "mapped-pkg": "npm:mapped-pkg@2" } }));
      const r = await prefetchRemote([`${pkgServer.url.origin}/mod.ts`], { root, remoteCacheDir: freshDir() });
      expect(r.packages).toEqual(["jsr:@fix/remote@1", "npm:inline-pkg@6", "npm:mapped-pkg@2/sub"]);
      expect(r.unresolved).toEqual([]);
      const ext = join(root, "ext.ts");
      writeFileSync(ext, "export {};\n");
      const deps = await prepareExtensionDeps(ext, { cacheDir: freshDir(), install: false, specifiers: r.packages });
      expect(Object.keys(deps.aliases)).toEqual(["jsr:@fix/remote@1", "npm:inline-pkg@6", "npm:mapped-pkg@2"]);
    } finally {
      await pkgServer.stop(true);
    }
  });

  test("an unmapped bare import of a remote module is reported, not fatal", async () => {
    const remoteCacheDir = freshDir();
    // mod.ts imports "mapped", which nothing maps without the project's deno.json.
    const r = await prefetchRemote([`${base}/mod.ts`], {
      root: freshDir(),
      config: false,
      cacheDir: aliasCache,
      remoteCacheDir,
    });
    expect(r.unresolved).toEqual([
      expect.objectContaining({ specifier: "mapped", importer: `${base}/mod.ts` }),
    ]);
  });

  test("allowRemote: false and non-URLs are rejected", async () => {
    await expect(prefetchRemote([`${base}/dep.ts`], { allowRemote: false })).rejects.toThrow(
      "remote imports are disabled",
    );
    await expect(prefetchRemote(["./x.ts"], { remoteCacheDir: freshDir() })).rejects.toThrow("not an http(s) URL");
  });
});
