// Bun.build({ plugins: [createDenoImportsPlugin()] }): bundles the fixtures,
// runs the bundles, and checks externals stay as written.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDenoImportsPlugin } from "../../../src/imports/mod.ts";
import { cache, project, projectOutput, run, versions, versionsOutput } from "./_fixtures.ts";

const out = realpathSync(mkdtempSync(join(tmpdir(), "buno-imports-build-")));
afterAll(() => rmSync(out, { recursive: true, force: true }));

async function bundle(config: Bun.BuildConfig): Promise<string> {
  const result = await Bun.build({ target: "bun", ...config });
  expect(result.logs.map(String)).toEqual([]);
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBe(1);
  return await result.outputs[0]!.text();
}

/** Writes `code` outside the fixtures and runs it there, so nothing resolves from them. */
async function runBundle(name: string, code: string): Promise<unknown> {
  const file = join(out, name);
  await Bun.write(file, code);
  const r = await run([file], out);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout);
}

describe("Bun.build", () => {
  test("without the plugin the fixtures do not bundle", async () => {
    const result = await Bun.build({ entrypoints: [join(project, "src/main.ts")], target: "bun", throw: false });
    expect(result.success).toBe(false);
  });

  test("workspace exports, imports, scopes, aliased npm and @jsr packages", async () => {
    const code = await bundle({
      entrypoints: [join(project, "src/main.ts")],
      plugins: [createDenoImportsPlugin({ root: project })],
    });
    expect(await runBundle("project.js", code)).toEqual(projectOutput);
  });

  test("two conflicting versions of npm: and jsr: packages in one build", async () => {
    const code = await bundle({
      entrypoints: [join(versions, "main.ts")],
      plugins: [createDenoImportsPlugin({ root: versions, config: false, cacheDir: cache })],
    });
    expect(code).toContain("isodep@1/extra");
    expect(code).toContain("isodep@2/extra");
    expect(await runBundle("versions.js", code)).toEqual(versionsOutput);
  });

  test("external specifiers (plugin option and Bun.build external) stay as written", async () => {
    const code = await bundle({
      entrypoints: [join(versions, "external.ts")],
      external: ["zod"],
      plugins: [createDenoImportsPlugin({ root: versions, config: false, cacheDir: cache, external: ["npm:zod*"] })],
    });
    expect(code).toMatch(/from\s*"npm:zod@4"/);
    expect(code).toMatch(/from\s*"zod"/);
    expect(code).toContain('"isodep@1"');
    expect(code).not.toContain("npm:isodep");
  });

  test("a Bun.build external entry covers its subpaths, as without the plugin", async () => {
    // deno.json maps "zz" to an npm: package, which Deno also applies to "zz/v4";
    // the host's external "zz" must still keep "zz/v4" external (one shared instance).
    const dir = join(out, "ext-subpath");
    mkdirSync(join(dir, "node_modules/zz"), { recursive: true });
    writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { zz: "npm:zz@4" } }));
    writeFileSync(
      join(dir, "node_modules/zz/package.json"),
      JSON.stringify({ name: "zz", version: "4.0.0", exports: { ".": "./i.js", "./v4": "./v4.js" } }),
    );
    writeFileSync(join(dir, "node_modules/zz/i.js"), 'export const z = "zz-BUNDLED";\n');
    writeFileSync(join(dir, "node_modules/zz/v4.js"), 'export const z = "zz-v4-BUNDLED";\n');
    writeFileSync(
      join(dir, "ext.ts"),
      'import { z } from "zz";\nimport { z as z4 } from "zz/v4";\nconsole.log(z, z4);\n',
    );
    const code = await bundle({
      entrypoints: [join(dir, "ext.ts")],
      external: ["zz"],
      plugins: [createDenoImportsPlugin()],
    });
    expect(code).toMatch(/from\s*"zz"/);
    expect(code).toMatch(/from\s*"zz\/v4"/);
    expect(code).not.toContain("BUNDLED");
  });

  test("one plugin object serves several builds", async () => {
    const plugin = createDenoImportsPlugin({ root: versions, config: false, cacheDir: cache });
    for (let i = 0; i < 2; i++) {
      const code = await bundle({ entrypoints: [join(versions, "main.ts")], plugins: [plugin] });
      expect(code).toContain("@fix/dual@2/sub");
    }
  });
});
