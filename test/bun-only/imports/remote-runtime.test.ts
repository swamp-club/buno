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
  test("BUNO_ALLOW_REMOTE=0 turns remote imports off, with a clear error", async () => {
    const r = await run(["--preload", preload, "main.ts"], project, env({ BUNO_ALLOW_REMOTE: "0" }));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`Cannot resolve "${server.base}/mod.ts": remote imports are turned off`);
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

describe("remote modules are on by default", () => {
  test("with no remote settings, the preload fetches into the per-user cache", async () => {
    const served = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response('export const v = "remote";\n', { headers: { "content-type": "application/typescript" } }),
    });
    const dir = tempDir("buno-default-remote-");
    try {
      writeFileSync(join(dir, "main.ts"), `import { v } from "${served.url.origin}/mod.ts";\nconsole.log(JSON.stringify(v));\n`);
      const r = await run(["--no-install", "--preload", preload, "main.ts"], dir, {
        XDG_CACHE_HOME: join(dir, "xdg"),
        BUNO_REMOTE_CACHE_DIR: undefined,
        BUNO_ALLOW_REMOTE: undefined,
      });
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout)).toBe("remote");
      if (process.platform === "linux") {
        expect(readdirSync(join(dir, "xdg/buno/remote")).some((f) => f.endsWith(".meta.json"))).toBe(true);
      }
    } finally {
      await served.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dynamic imports and import attributes in remote modules", () => {
  /** Runs a main.ts that prints `v` of `entry`, served with the other TypeScript `bodies`. */
  async function runRemote(bodies: Record<string, string>, entry: string) {
    const ts = { "content-type": "application/typescript" };
    const served = Bun.serve({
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
      writeFileSync(
        join(dir, "main.ts"),
        `import { v } from "${served.url.origin}${entry}";\nconsole.log(JSON.stringify(v));\n`,
      );
      return await run(["--no-install", "--preload", preload, "main.ts"], dir, {
        BUNO_REMOTE_CACHE_DIR: join(dir, "rcache"),
      });
    } finally {
      await served.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("computed dynamic imports resolve against the module's URL (and its import map), as in Deno", async () => {
    const r = await runRemote({
      "/lib/dyn.ts": 'const rel = "./frag.ts";\nconst bare = "mapped";\n' +
        'export const v = (await import(rel)).v + "+" + (await import(bare)).v;\n',
      "/lib/frag.ts": 'export const v = "frag";\n',
    }, "/lib/dyn.ts");
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toBe("frag+mapped");
  });

  test("a remote script imported as text is not run, statically or through a computed import", async () => {
    const frag = 'throw new Error("frag.ts was run");\n';
    const r = await runRemote({
      "/lib/typed.ts": 'import text from "./frag.ts" with { type: "text" };\nconst rel = "./frag.ts";\n' +
        'export const v = [text, (await import(rel, { with: { type: "text" } })).default];\n',
      "/lib/frag.ts": frag,
    }, "/lib/typed.ts");
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([frag, frag]);
  });
});
