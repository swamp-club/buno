// Runtime remote modules: `bun --preload ./src/imports.ts` in a child
// process with BUNO_REMOTE_CACHE_DIR, against a local Bun.serve fixture. The
// cache sits under node_modules to prove the onLoad filter still covers it.

import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cache as aliasCache, repo, run } from "./_fixtures.ts";
import { remoteOutput, startRemoteServer, tempDir, writeRemoteProject } from "./_remote.ts";

const preload = join(repo, "src/imports.ts");
const server = startRemoteServer();
const project = writeRemoteProject(server.base);
const remoteCacheDir = join(project, "node_modules/.cache/buno-remote");
afterAll(async () => {
  await server.stop();
  rmSync(project, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}) => ({
  BUNO_IMPORTS_CACHE_DIR: aliasCache,
  BUNO_REMOTE_CACHE_DIR: remoteCacheDir,
  ...extra,
});

describe("bun --preload buno/imports with remote modules", () => {
  test("without remote support the import fails with a clear error", async () => {
    const r = await run(["--preload", preload, "main.ts"], project, { BUNO_IMPORTS_CACHE_DIR: aliasCache });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`Cannot resolve "${server.base}/mod.ts": remote imports are not enabled`);
    expect(server.total()).toBe(0);
  });

  test("fetches, caches and runs the remote graph (redirect, relative, JSON, npm:, import map)", async () => {
    const r = await run(["--preload", preload, "main.ts"], project, env());
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(remoteOutput);
    expect(server.hits.get("/v2/rel.ts")).toBe(1);
    expect(server.hits.get("/old/rel.ts")).toBeUndefined();
    expect(server.hits.get("/types.ts")).toBeUndefined();
    const files = readdirSync(remoteCacheDir);
    expect(files.some((f) => f.endsWith(".meta.json"))).toBe(true);
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a second run reuses the cache", async () => {
    const total = server.total();
    const r = await run(["--preload", preload, "main.ts"], project, env());
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(remoteOutput);
    expect(server.total()).toBe(total);
  });

  test("BUNO_ALLOW_REMOTE=cache-only runs offline; a miss fails cleanly", async () => {
    await server.stop();
    const r = await run(["--preload", preload, "main.ts"], project, env({ BUNO_ALLOW_REMOTE: "cache-only" }));
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(remoteOutput);

    const miss = await run(["--preload", preload, "uncached.ts"], project, env({ BUNO_ALLOW_REMOTE: "cache-only" }));
    expect(miss.code).not.toBe(0);
    expect(miss.stderr).toContain(`Cannot load ${server.base}/plain.ts: it is not in the remote module cache`);
  });
});

describe("computed dynamic imports in remote modules", () => {
  test("resolve against the module's URL (and its import map), as in Deno", async () => {
    const ts = { "content-type": "application/typescript" };
    const bodies: Record<string, string> = {
      "/lib/dyn.ts": 'const rel = "./frag.ts";\nconst bare = "mapped";\n' +
        'export const v = (await import(rel)).v + "+" + (await import(bare)).v;\n',
      "/lib/frag.ts": 'export const v = "frag";\n',
    };
    const dyn = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const body = bodies[new URL(req.url).pathname];
        return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { headers: ts });
      },
    });
    const dir = tempDir("buno-dyn-");
    try {
      writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { mapped: "./mapped.ts" } }));
      writeFileSync(join(dir, "mapped.ts"), 'export const v = "mapped";\n');
      writeFileSync(join(dir, "main.ts"), `import { v } from "${dyn.url.origin}/lib/dyn.ts";\nconsole.log(v);\n`);
      const r = await run(["--no-install", "--preload", preload, "main.ts"], dir, {
        BUNO_REMOTE_CACHE_DIR: join(dir, "rcache"),
      });
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe("frag+mapped");
    } finally {
      await dyn.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
