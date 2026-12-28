// Bun.build({ plugins: [createDenoImportsPlugin()] }): bundles the fixtures,
// runs the bundles, and checks externals stay as written.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  test("the plugin's external option covers relative imports, and only those it names", async () => {
    const dir = join(out, "ext-relative");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "dep.ts"), 'export const dep = "dep-BODY";\n');
    writeFileSync(join(dir, "sub/a.js"), 'export const a = "sub-BODY";\n');
    writeFileSync(join(dir, "main.ts"), 'import { dep } from "./dep.ts";\nimport { a } from "./sub/a.js";\nconsole.log(dep, a);\n');
    const cases: [string, string[]][] = [
      ["./dep.ts", ["./dep.ts"]],
      ["./sub", ["./sub/a.js"]],
      ["./sub/*", ["./sub/a.js"]],
      ["*/a.js", ["./sub/a.js"]],
      ["./dep", []],
    ];
    for (const [entry, kept] of cases) {
      const code = await bundle({ entrypoints: [join(dir, "main.ts")], plugins: [createDenoImportsPlugin({ external: [entry] })] });
      const bodies = [["./dep.ts", "dep-BODY"], ["./sub/a.js", "sub-BODY"]] as const;
      for (const [specifier, body] of bodies) {
        expect([entry, specifier, code.includes(`"${specifier}"`), code.includes(body)])
          .toEqual([entry, specifier, kept.includes(specifier), !kept.includes(specifier)]);
      }
    }
  });

  test("one plugin object serves several builds", async () => {
    const plugin = createDenoImportsPlugin({ root: versions, config: false, cacheDir: cache });
    for (let i = 0; i < 2; i++) {
      const code = await bundle({ entrypoints: [join(versions, "main.ts")], plugins: [plugin] });
      expect(code).toContain("@fix/dual@2/sub");
    }
  });
});

describe("ES modules that ask whether they run as CommonJS (Bun.build)", () => {
  // As ejs 4's lib/esm/utils.js. Each must take the ES module's branch, as in Deno.
  const modules: Record<string, string> = {
    "guard.js": `const u = { from: "guard" };\nif (typeof exports != 'undefined') {\n  module.exports = u;\n}\nexport default u;\n`,
    "umd.mjs": `export const kind = typeof module === "object" && typeof exports === "object" ? "cjs" : "esm";\n`,
    "typed.ts": `const u: { from: string } = { from: "typed" };\nif (typeof (module as unknown) !== "undefined") throw new Error("cjs");\nexport { u };\n`,
    "hashbang.js": `#!/usr/bin/env node\nexport const line = typeof exports === "undefined" ? new Error().stack.length > 0 : "cjs";\n`,
    // Its own `module`: must keep its value.
    "own.js": `const module = { exports: "mine" };\nexport const own = typeof module === "object" ? module.exports : "lost";\n`,
    "function.js": `function module() {}\nexport const fn = [typeof module, typeof exports].join();\n`,
    // Without a named export.
    "star.js": `export * from "./starred.js";\nif (typeof module !== "undefined") module.exports = {};\n`,
    "starred.js": `export const star = "star";\n`,
    "empty.ts": `if (typeof exports !== "undefined") throw new Error("cjs");\nexport {};\n`,
    "types.ts": `export type T = 1;\nif (typeof exports !== "undefined") throw new Error("cjs");\n`,
    "await.js": `import "./starred.js";\nawait 0;\nif (typeof exports !== "undefined") throw new Error("cjs");\n`,
    // CommonJS stays CommonJS.
    "common.cjs": `if (typeof exports === "object") module.exports = { common: "cjs" };\n`,
    "common.js": `if (typeof exports === "object") module.exports = { common: "js" };\n`,
  };

  test("take the ES module branch, and CommonJS files are unchanged", async () => {
    const dir = join(out, "commonjs-guard");
    mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(modules)) writeFileSync(join(dir, name), source);
    writeFileSync(
      join(dir, "main.ts"),
      `import guard from "./guard.js";\nimport { kind } from "./umd.mjs";\nimport { u } from "./typed.ts";\n` +
        `import { line } from "./hashbang.js";\nimport { own } from "./own.js";\nimport { fn } from "./function.js";\n` +
        `import c1 from "./common.cjs";\nimport c2 from "./common.js";\n` +
        `import { star } from "./star.js";\nimport "./empty.ts";\nimport "./types.ts";\nimport "./await.js";\n` +
        `console.log(JSON.stringify({ guard: guard.from, kind, typed: u.from, line, own, fn, star, c1: c1.common, c2: c2.common }));\n`,
    );
    const code = await bundle({ entrypoints: [join(dir, "main.ts")], plugins: [createDenoImportsPlugin()] });
    expect(await runBundle("commonjs-guard.js", code)).toEqual({
      guard: "guard",
      kind: "esm",
      typed: "typed",
      line: true,
      own: "mine",
      fn: "function,undefined",
      star: "star",
      c1: "cjs",
      c2: "js",
    });
  });

  test("keep it in a bundle that is run as CommonJS", async () => {
    // Without an import or export the bundle is CommonJS to Bun and Node, for want of the `// @bun` of target "bun".
    const file = join(out, "guard-main.js");
    writeFileSync(
      file,
      `if (typeof module === "object" && typeof exports === "object") throw new Error("cjs");\n` +
        `console.log(JSON.stringify(typeof module));\nexport {};\n`,
    );
    const code = await bundle({ entrypoints: [file], target: "node", plugins: [createDenoImportsPlugin()] });
    expect(await runBundle("guard-main-bundle.js", code)).toBe("undefined");
  });

  test("keep their directives", async () => {
    const file = join(out, "directive.js");
    writeFileSync(file, `"use client";\nexport const kind = typeof module; // esm`);
    const code = await bundle({ entrypoints: [file], plugins: [createDenoImportsPlugin()] });
    expect(code).toMatch(/^"use client";$/m);
  });

  test("stay text (or a file, or base64) when imported as that, with and without remote modules", async () => {
    const dir = join(out, "guard-text");
    mkdirSync(dir, { recursive: true });
    const guard = modules["guard.js"]!;
    writeFileSync(join(dir, "guard.js"), guard);
    writeFileSync(join(dir, "other.ts"), `import u from "./guard.js";\nexport const from = u.from;\n`);
    writeFileSync(
      join(dir, "main.ts"),
      `import text from "./guard.js" with { type: "text" };\nimport { from } from "./other.ts";\n` +
        `const again = (await import("./guard.js", { with: { type: "text" } })).default;\n` +
        `console.log(JSON.stringify({ text, again, from }));\n`,
    );
    writeFileSync(join(dir, "encoded.ts"), `import s from "./guard.js" with { type: "base64" };\nconsole.log(JSON.stringify(typeof s));\n`);
    for (const allowRemote of [true, false]) {
      const plugins = [createDenoImportsPlugin({ allowRemote })];
      const code = await bundle({ entrypoints: [join(dir, "main.ts")], plugins });
      expect(await runBundle("guard-text.js", code)).toEqual({ text: guard, again: guard, from: "guard" });
      expect(await runBundle("guard-encoded.js", await bundle({ entrypoints: [join(dir, "encoded.ts")], plugins }))).toBe("string");
    }
  });

  test("stay the text of the file the build's target and conditions choose in a package", async () => {
    const dir = join(out, "guard-conditions");
    const pkg = join(dir, "node_modules/conditional");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "conditional", exports: { "./x.js": { browser: "./browser.js", mine: "./mine.js", default: "./default.js" } } }),
    );
    for (const name of ["browser", "mine", "default"]) writeFileSync(join(pkg, `${name}.js`), `// ${name}\n${modules["guard.js"]}`);
    writeFileSync(join(dir, "main.ts"), `import x from "conditional/x.js" with { type: "text" };\nconsole.log(JSON.stringify(x));\n`);
    const builds: Record<string, Partial<Bun.BuildConfig>> = { browser: { target: "browser" }, mine: { conditions: ["mine"] }, default: {} };
    for (const [name, options] of Object.entries(builds)) {
      const code = await bundle({ entrypoints: [join(dir, "main.ts")], plugins: [createDenoImportsPlugin()], ...options });
      expect(await runBundle(`guard-${name}.js`, code)).toBe(`// ${name}\n${modules["guard.js"]}`);
    }
  });

  test("an importer given in memory counts, also as the entry point", async () => {
    const dir = join(out, "guard-memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "guard.js"), modules["guard.js"]!);
    const main = join(dir, "main.ts");
    const files = { [main]: `import text from "./guard.js" with { type: "text" };\nconsole.log(JSON.stringify(text));\n` };
    for (const allowRemote of [true, false]) {
      const code = await bundle({ entrypoints: [main], files, plugins: [createDenoImportsPlugin({ allowRemote })] });
      expect(await runBundle("guard-memory.js", code)).toBe(modules["guard.js"]);
    }
  });

  test("Bun.build's loader and files options still apply to them", async () => {
    const dir = join(out, "guard-options");
    mkdirSync(dir, { recursive: true });
    const guard = join(dir, "guard.js");
    writeFileSync(guard, modules["guard.js"]!);
    writeFileSync(join(dir, "main.ts"), `import u from "./guard.js";\nconsole.log(JSON.stringify(u));\n`);
    const config = { entrypoints: [join(dir, "main.ts")], plugins: [createDenoImportsPlugin()] };
    expect(await runBundle("guard-loader.js", await bundle({ ...config, loader: { ".js": "text" } }))).toBe(modules["guard.js"]);
    const files = { [guard]: `export default "in memory";\n` };
    expect(await runBundle("guard-files.js", await bundle({ ...config, files }))).toBe("in memory");
  });
});

test("an import() of a missing file in two ways is left to fail when it runs (Bun.build)", async () => {
  const file = join(out, "missing-main.ts");
  writeFileSync(
    file,
    `const got = [];\ntry { await import("./missing.ts", { with: { type: "text" } }); } catch { got.push("text"); }\n` +
      `try { await import("./missing.ts"); } catch { got.push("module"); }\nconsole.log(JSON.stringify(got));\n`,
  );
  const code = await bundle({ entrypoints: [file], plugins: [createDenoImportsPlugin()] });
  expect(await runBundle("missing.js", code)).toEqual(["text", "module"]);
  // It is still imported by the name the source gives, so one made after the build is found.
  await Bun.write(join(out, "missing.ts"), "export {};\n");
  expect(await runBundle("missing.js", code)).toEqual([]);
});

describe("a file imported in two ways (Bun.build)", () => {
  const twoWays = (specifier: string) =>
    `import value from "${specifier}" with { type: "json" };\nimport text from "${specifier}" with { type: "text" };\n` +
    `console.log(JSON.stringify({ value, text }));\n`;
  const project = (name: string, files: Record<string, string>): string => {
    const dir = join(out, name);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    return dir;
  };

  test("stays external in both when packages are, installed or not", async () => {
    const dir = project("two-ways-external", {
      "main.ts": twoWays("here/data.json") + twoWays("absent/data.json").replaceAll(/\b(value|text)\b(?!")/g, "$1b"),
      "node_modules/here/package.json": `{"name":"here"}`,
      "node_modules/here/data.json": `{"a":1}`,
    });
    const code = await bundle({ entrypoints: [join(dir, "main.ts")], packages: "external", plugins: [createDenoImportsPlugin()] });
    for (const specifier of ["here/data.json", "absent/data.json"]) {
      for (const type of ["json", "text"]) expect(code).toContain(`from "${specifier}" with { type: "${type}" }`);
    }
  });

  test("reads the files given in memory", async () => {
    const dir = project("two-ways-memory", { "deno.json": `{"imports":{"mapped":"./data.json"}}`, "data.json": `{"from":"disk"}` });
    const main = join(dir, "main.ts");
    const memory = `{"from":"memory"}`;
    const contents = { string: memory, blob: new Blob([memory]), bytes: new TextEncoder().encode(memory) };
    for (const content of Object.values(contents)) {
      for (const specifier of ["./data.json", "./only.json", "mapped"]) {
        const files = { [main]: twoWays(specifier), [join(dir, "data.json")]: content, [join(dir, "only.json")]: content };
        const code = await bundle({ entrypoints: [main], files, plugins: [createDenoImportsPlugin()] });
        expect(await runBundle("two-ways-memory.js", code)).toEqual({ value: { from: "memory" }, text: memory });
      }
    }
  });

  test("is left to Bun where only the bundler knows the file", async () => {
    const dir = project("two-ways-unknown", {
      "tsconfig.other.json": `{"compilerOptions":{"paths":{"@data/*":["./data/*"]}}}`,
      "data/x.json": `{"from":"paths"}`,
      "node_modules/conditional/package.json": JSON.stringify({
        name: "conditional",
        exports: { "./x.json": { browser: "./browser.json", default: "./default.json" } },
      }),
      "node_modules/conditional/browser.json": `{"from":"browser"}`,
      "node_modules/conditional/default.json": `{"from":"default"}`,
      "paths.ts": twoWays("@data/x.json"),
      "conditional.ts": twoWays("conditional/x.json"),
    });
    const builds = [
      { entry: "paths.ts", from: "paths", options: { tsconfig: join(dir, "tsconfig.other.json") } },
      { entry: "conditional.ts", from: "browser", options: { target: "browser" } },
      { entry: "conditional.ts", from: "default", options: { target: "node" } },
    ] as const;
    for (const { entry, from, options } of builds) {
      const code = await bundle({ entrypoints: [join(dir, entry)], plugins: [createDenoImportsPlugin()], ...options });
      expect(await runBundle("two-ways-unknown.js", code)).toMatchObject({ value: { from } });
    }
  });

  test("has its type also behind a comment", async () => {
    const dir = project("two-ways-comment", {
      "deno.json": `{"imports":{"mapped":"./lib.ts"}}`,
      "lib.ts": "export const a = 1;\n",
      "main.ts": `import text from "mapped" with /* its source */ { type: "text" };\n` +
        `import again from "./lib.ts" with // and here\n  { type: "text" };\nimport { a } from "./lib.ts";\n` +
        `console.log(JSON.stringify([text, again, a]));\n`,
    });
    const code = await bundle({ entrypoints: [join(dir, "main.ts")], plugins: [createDenoImportsPlugin()] });
    expect(await runBundle("two-ways-comment.js", code)).toEqual(["export const a = 1;\n", "export const a = 1;\n", 1]);
  });
});

test("a package's `sideEffects: false` still drops the modules nothing uses (Bun.build)", async () => {
  const dir = join(out, "side-effects");
  mkdirSync(join(dir, "node_modules/ui"), { recursive: true });
  const files = {
    "node_modules/ui/package.json": `{"name":"ui","type":"module","sideEffects":false,"main":"index.js"}`,
    "node_modules/ui/index.js": `export * from "./used.js";\nexport * from "./unused.js";\n`,
    "node_modules/ui/used.js": `export const used = "used";\n`,
    "node_modules/ui/unused.js": `throw new Error("loaded");\nexport const unused = 1;\n`,
    "main.ts": `import { used } from "ui";\nconsole.log(JSON.stringify(used));\n`,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  for (const allowRemote of [true, "cache-only", false] as const) {
    const plugins = [createDenoImportsPlugin({ allowRemote })];
    expect(await runBundle("side-effects.js", await bundle({ entrypoints: [join(dir, "main.ts")], plugins }))).toBe("used");
  }
});

test("the plugin bundles the pages of Bun.serve (bunfig's [serve.static] plugins)", async () => {
  const dir = join(out, "serve");
  mkdirSync(dir, { recursive: true });
  const files = {
    "bunfig.toml": `[serve.static]\nplugins = ["./plugin.ts"]\n`,
    "plugin.ts": `import { createDenoImportsPlugin } from ${JSON.stringify(join(import.meta.dir, "../../../src/imports/mod.ts"))};\n` +
      `export default createDenoImportsPlugin();\n`,
    "deno.json": `{"imports":{"lib":"./lib.ts"}}`,
    "lib.ts": `export const lib = "from the import map";\n`,
    "app.ts": `import { lib } from "lib";\nimport text from "./lib.ts" with { type: "text" };\nconsole.log(lib, text);\n`,
    "index.html": `<!doctype html><script type="module" src="./app.ts"></script>\n`,
    "server.ts": `import index from "./index.html";\n` +
      `const server = Bun.serve({ port: 0, hostname: "127.0.0.1", development: false, routes: { "/": index } });\n` +
      `const page = await (await fetch(server.url)).text();\n` +
      `const script = await (await fetch(new URL(/src="([^"]+)"/.exec(page)![1]!, server.url))).text();\n` +
      `console.log(JSON.stringify([script.includes("from the import map"), script.includes("export const lib")]));\n` +
      `await server.stop(true);\n`,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const r = await run(["server.ts"], dir);
  expect(r).toEqual({ code: 0, stderr: "", stdout: "[true,true]\n" });
});
