// Where the scanner/installer, `buno sync` and the resolver/plugin must
// agree: Deno's implicit package subpaths, import-map keys installed by
// `buno sync` under their own name, and Bun.build's deno.json discovery
// starting at the entry point (as prepareExtensionDeps does).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createDenoImportsPlugin,
  createDenoResolver,
  DenoResolveError,
  scanExtensionGraph,
} from "../../../src/imports/mod.ts";

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

/** A temporary tree from `{ relativePath: content }` (objects are written as JSON). */
function tree(files: Record<string, string | object>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-imports-int-")));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}

const fakePackage = (name: string, marker: string) => ({
  [`package.json`]: { name, version: "1.0.0", exports: { ".": "./index.js", "./sub": "./sub.js" } },
  [`index.js`]: `export const marker = "${marker}";`,
  [`sub.js`]: `export const marker = "${marker}/sub";`,
});
const under = (dir: string, files: Record<string, string | object>) =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

describe("import-map entries for whole packages", () => {
  const dir = tree({
    "deno.json": { imports: { pkg: "npm:fake-pkg@1", "@std/thing": "jsr:@std/thing@^1" } },
    "main.ts":
      `import { marker } from "pkg/sub";\nimport { marker as t } from "@std/thing/sub";\nexport { marker, t };\n`,
    ...under("node_modules/fake-pkg", fakePackage("fake-pkg", "fake-pkg")),
    ...under("node_modules/@jsr/std__thing", fakePackage("@jsr/std__thing", "thing")),
  });
  const main = join(dir, "main.ts");

  test("also map their subpaths, as in Deno and the scanner", () => {
    const r = createDenoResolver({ root: dir });
    expect(r.resolve("pkg/sub", main)?.path).toBe(join(dir, "node_modules/fake-pkg/sub.js"));
    expect(r.resolve("@std/thing/sub", main)?.path).toBe(join(dir, "node_modules/@jsr/std__thing/sub.js"));
    expect(scanExtensionGraph(main).specifiers).toEqual(["jsr:@std/thing@^1", "npm:fake-pkg@1"]);
  });

  test("a trailing-slash key still wins over the implicit subpath", () => {
    const d = tree({
      "deno.json": { imports: { pkg: "npm:fake-pkg@1", "pkg/": "./local/" } },
      "local/sub": "export {};",
      ...under("node_modules/fake-pkg", fakePackage("fake-pkg", "fake-pkg")),
    });
    expect(createDenoResolver({ root: d }).resolve("pkg/sub", join(d, "main.ts"))?.path).toBe(join(d, "local/sub"));
  });
});

describe("import-map keys installed under their own name (buno sync)", () => {
  const dir = tree({
    "deno.json": { imports: { short: "npm:@scope/long@1", other: "npm:@scope/real@1" } },
    ...under("node_modules/short", fakePackage("@scope/long", "long")),
    // Some other package that happens to be called like the key.
    ...under("node_modules/other", fakePackage("unrelated", "unrelated")),
  });
  const main = join(dir, "main.ts");

  test("resolve when the package there is the mapped one", () => {
    const r = createDenoResolver({ root: dir });
    expect(r.resolve("short", main)?.path).toBe(join(dir, "node_modules/short/index.js"));
    expect(r.resolve("short/sub", main)?.path).toBe(join(dir, "node_modules/short/sub.js"));
  });

  test("are not used when the package there is a different one", () => {
    const r = createDenoResolver({ root: dir });
    expect(() => r.resolve("other", main)).toThrow(DenoResolveError);
  });
});

describe("Bun.build without root or config", () => {
  const dir = tree({
    "ext/deno.json": { imports: { greet: "./greet.ts" } },
    "ext/greet.ts": `export const greet = "from the extension's deno.json";`,
    "ext/main.ts": `import { greet } from "greet";\nexport { greet };\n`,
  });
  const build = (options: Parameters<typeof createDenoImportsPlugin>[0]) =>
    Bun.build({
      entrypoints: [join(dir, "ext/main.ts")],
      target: "bun",
      throw: false,
      plugins: [createDenoImportsPlugin(options)],
    });

  test("discovers deno.json from the first entry point (the working directory has none)", async () => {
    const r = await build({});
    expect(r.logs.map(String)).toEqual([]);
    expect(await r.outputs[0]!.text()).toContain("from the extension's deno.json");
  });

  test("an explicit root or config still decides", async () => {
    expect((await build({ config: false })).success).toBe(false);
    expect((await build({ root: tmpdir() })).success).toBe(false);
  });
});
