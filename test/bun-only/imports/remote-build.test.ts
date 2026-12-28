// Bun.build bundling an extension that imports remote URLs (buno-http
// namespace), against a local Bun.serve fixture.

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDenoImportsPlugin, type DenoImportsOptions } from "../../../src/imports/mod.ts";
import { cache as aliasCache, run } from "./_fixtures.ts";
import { remoteOutput, startRemoteServer, tempDir, writeRemoteProject } from "./_remote.ts";

const server = startRemoteServer();
const project = writeRemoteProject(server.base);
const out = tempDir("buno-remote-build-out-");
const remoteCacheDir = join(project, "node_modules/.cache/buno-remote");
afterAll(async () => {
  await server.stop();
  rmSync(project, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
});

function build(entry: string, options: DenoImportsOptions) {
  return Bun.build({
    entrypoints: [join(project, entry)],
    target: "bun",
    throw: false,
    plugins: [createDenoImportsPlugin({ root: project, cacheDir: aliasCache, ...options })],
  });
}

async function bundleAndRun(name: string, options: DenoImportsOptions): Promise<{ code: string; output: unknown }> {
  const result = await build("main.ts", options);
  expect(result.logs.map(String)).toEqual([]);
  expect(result.success).toBe(true);
  const code = await result.outputs[0]!.text();
  const file = join(out, name);
  await Bun.write(file, code);
  const r = await run([file], out);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return { code, output: JSON.parse(r.stdout) };
}

describe("Bun.build with remote modules", () => {
  test("remote imports are an error with allowRemote: false", async () => {
    const result = await build("main.ts", { allowRemote: false, remoteCacheDir });
    expect(result.success).toBe(false);
    expect(result.logs.map(String).join("\n")).toContain(
      `Cannot resolve "${server.base}/mod.ts": remote imports are turned off`,
    );
    expect(server.total()).toBe(0);
  });

  test("bundles TS, JS and JSON remote modules, redirects, npm: and import-mapped imports", async () => {
    const { code, output } = await bundleAndRun("first.js", { remoteCacheDir });
    expect(output).toEqual(remoteOutput);
    // Modules keep their (final) URLs as names in the buno-http namespace.
    expect(code).toContain(`buno-http:${server.base}/v2/entry.ts`);
    expect(code).not.toContain(`${server.base}/old/entry.ts`);
    expect(server.hits.get("/old/entry.ts")).toBe(1);
    expect(server.hits.get("/v2/rel.ts")).toBe(1);
    expect(server.hits.get("/old/rel.ts")).toBeUndefined();
    expect(server.hits.get("/types.ts")).toBeUndefined();
  });

  test("a second build reuses the cache", async () => {
    const total = server.total();
    const { output } = await bundleAndRun("second.js", { remoteCacheDir });
    expect(output).toEqual(remoteOutput);
    expect(server.total()).toBe(total);
  });

  test("a remote script imported as text is bundled as text, not as code", async () => {
    writeFileSync(
      join(project, "astext.ts"),
      `import text from "${server.base}/dep.ts" with { type: "text" };\nconsole.log(JSON.stringify(text));\n`,
    );
    const result = await build("astext.ts", { remoteCacheDir });
    expect(result.logs.map(String)).toEqual([]);
    const file = join(out, "astext.js");
    await Bun.write(file, await result.outputs[0]!.text());
    const r = await run([file], out);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toBe(`export const dep: string = "dep";`);
  });

  test("a remote script's require() of a relative path is bundled", async () => {
    writeFileSync(join(project, "requires.ts"), `import { js } from "${server.base}/requires.js";\nconsole.log(JSON.stringify(js));\n`);
    const result = await build("requires.ts", { remoteCacheDir });
    expect(result.logs.map(String)).toEqual([]);
    const file = join(out, "requires.js");
    await Bun.write(file, await result.outputs[0]!.text());
    const r = await run([file], out);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toBe("js");
  });

  test("cache-only works offline; a miss fails the build cleanly", async () => {
    await server.stop();
    const { output } = await bundleAndRun("offline.js", { remoteCacheDir, allowRemote: "cache-only" });
    expect(output).toEqual(remoteOutput);

    const miss = await build("uncached.ts", { remoteCacheDir, allowRemote: "cache-only" });
    expect(miss.success).toBe(false);
    expect(miss.logs.map(String).join("\n")).toContain(
      `Cannot load ${server.base}/plain.ts: it is not in the remote module cache`,
    );
  });
});
