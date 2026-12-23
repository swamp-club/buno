// Where the scanner/installer, `buno sync` and the resolver/plugin must
// agree: Deno's implicit package subpaths, import-map keys installed by
// `buno sync` under their own name, and Bun.build's deno.json discovery
// starting at the entry point (as prepareExtensionDeps does). Also what the
// plugin must leave as Bun has it: stylesheet references under Bun.build, and
// at runtime CommonJS modules and scripts imported as text or files. And
// `.wasm` imports under Bun.build, which are WebAssembly modules as in Deno.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  createDenoImportsPlugin,
  createDenoResolver,
  DenoResolveError,
  scanExtensionGraph,
} from "../../../src/imports/mod.ts";
import { repo, run, wasmBindgenLike } from "./_fixtures.ts";

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

/** A temporary tree from `{ relativePath: content }` (objects other than bytes are written as JSON). */
function tree(files: Record<string, string | Uint8Array | object>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-imports-int-")));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === "string" || content instanceof Uint8Array ? content : JSON.stringify(content));
  }
  return dir;
}

const fakePackage = (name: string, marker: string) => ({
  [`package.json`]: { name, version: "1.0.0", exports: { ".": "./index.js", "./sub": "./sub.js" } },
  [`index.js`]: `export const marker = "${marker}";`,
  [`sub.js`]: `export const marker = "${marker}/sub";`,
});
const under = (dir: string, files: Record<string, string | Uint8Array | object>) =>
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

  test("never stand in for a subpath the package does not export", () => {
    const d = tree({
      "deno.json": { imports: { "fake-pkg": "npm:fake-pkg@1/missing", ok: "npm:fake-pkg@1/sub" } },
      ...under("node_modules/fake-pkg", fakePackage("fake-pkg", "fake-pkg")),
    });
    const r = createDenoResolver({ root: d });
    expect(r.resolve("ok", join(d, "main.ts"))?.path).toBe(join(d, "node_modules/fake-pkg/sub.js"));
    // Not the package root (node_modules/fake-pkg/index.js).
    expect(() => r.resolve("fake-pkg", join(d, "main.ts"))).toThrow(DenoResolveError);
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

  test("a stylesheet's and an HTML page's http(s) references are not module imports", async () => {
    const d = tree({
      "style.css": `@import url("https://fonts.invalid/a.css");\n.a { background: url("https://cdn.invalid/a.png"); }`,
      "main.ts": `import "./style.css";\nexport const ok = true;\n`,
      "index.html": `<!doctype html><html><head><script src="https://cdn.invalid/lib.js"></script>` +
        `<script type="module" src="./main.ts"></script></head><body></body></html>\n`,
    });
    // With remote modules off (they would be "not enabled") and on (they would be fetched as modules).
    for (const remote of [{}, { allowRemote: "cache-only" as const, remoteCacheDir: join(d, "remote") }]) {
      for (const entry of ["main.ts", "index.html"]) {
        const r = await Bun.build({
          entrypoints: [join(d, entry)],
          target: "browser",
          throw: false,
          plugins: [createDenoImportsPlugin({ config: false, ...remote })],
        });
        expect(r.logs.map(String)).toEqual([]);
        expect(r.success).toBe(true);
      }
    }
  });
});

describe("CommonJS modules beside Deno modules (runtime)", () => {
  const dir = tree({
    "deno.json": { imports: { helper: "./helper.mjs" } },
    "helper.mjs": `export const helper = "helper";\n`,
    // module.exports is a function: require() must return it, not a namespace.
    "fn.js": `module.exports = function fn() { return "fn"; };\n`,
    "uses_fn.js": `const fn = require("./fn.js");\n` +
      `module.exports = { viaRequire: typeof fn === "function" ? fn() : typeof fn };\n`,
    // A require() cycle sees the exports assigned so far.
    "c1.js": `exports.name = "c1";\nconst c2 = require("./c2.js");\nexports.other = c2.name;\n`,
    "c2.js": `exports.name = "c2";\nconst c1 = require("./c1.js");\nexports.other = c1.name;\n`,
    "this.js": `(function (root) { root.viaThis = true; })(this);\nexports.self = this === module.exports;\n`,
    // import(): relative, through the import map, computed, and next to a method named import.
    "lazy.js": [
      `class Loader { async import(spec) { return "method:" + spec; } }`,
      `exports.relative = () => import("./helper.mjs").then((m) => m.helper);`,
      `exports.mapped = () => import("helper").then((m) => m.helper);`,
      `exports.computed = (name) => import("./" + name + ".mjs").then((m) => m.helper);`,
      `exports.method = () => new Loader().import("x");`,
    ].join("\n"),
    // ES modules whose text mentions module.exports.
    "script.js": `const { basename } = await import("node:path");\n` +
      `globalThis.script = basename("module.exports = 1");\n`,
    "script.mjs": `// module.exports = 1\nglobalThis.mjs = typeof (await import("node:fs")).readFileSync;\n`,
    "main.ts": [
      `import uses from "./uses_fn.js";`,
      `import c1 from "./c1.js";`,
      `import c2 from "./c2.js";`,
      `import self from "./this.js";`,
      `import lazy from "./lazy.js";`,
      `import "./script.js";`,
      `import "./script.mjs";`,
      `const g = globalThis as Record<string, unknown>;`,
      `console.log(JSON.stringify({`,
      `  viaRequire: uses.viaRequire, cycle: [c1.other, c2.other], self: self.self, leaked: "viaThis" in g,`,
      `  relative: await lazy.relative(), mapped: await lazy.mapped(), computed: await lazy.computed("helper"),`,
      `  method: await lazy.method(), script: g.script, mjs: g.mjs,`,
      `}));`,
    ].join("\n"),
  });

  test("load as they do without the plugin", async () => {
    const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), "main.ts"], dir);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      viaRequire: "fn",
      cycle: ["c2", "c1"],
      self: true,
      leaked: false,
      relative: "helper",
      mapped: "helper",
      computed: "helper",
      method: "method:x",
      script: "module.exports = 1",
      mjs: "function",
    });
  });

  const more = tree({
    "deno.json": { imports: { helper: "./helper.ts" } },
    "helper.ts": `export const helper = "helper";\n`,
    // A function's properties are named exports too.
    "fn.js": `function main() { return "main"; }\nmain.helper = () => "helper";\nmodule.exports = main;\n`,
    // Without __esModule, the default export is module.exports itself.
    "default_key.js": `exports.default = "d";\nexports.other = "o";\n`,
    // Imported, then required while the graph is still loading: evaluated once.
    "counter.js": `globalThis.count = (globalThis.count ?? 0) + 1;\nmodule.exports = { n: globalThis.count };\n`,
    "user.js": `module.exports = { n: require("./counter.js").n };\n`,
    // CommonJS only by the variables they name: Bun must still run them.
    "script.js": `const { sep } = require("node:path");\nglobalThis.script = typeof sep + ":" + typeof __dirname;\n`,
    "script.ts": `const { sep }: { sep: string } = require("node:path");\n` +
      `(globalThis as { ts?: string }).ts = typeof sep + ":" + typeof __filename;\n`,
    "private.js": `class L {\n  #import(x) { return "private:" + x; }\n  run(x) { return this.#import(x); }\n}\n` +
      `module.exports = { run: (x) => new L().run(x) };\n`,
    "hashbang.js": `#!/usr/bin/env node\nmodule.exports = { ok: true };\n`,
    "main.ts": [
      `#!/usr/bin/env -S deno run`,
      `import { helper as mapped } from "helper";`,
      `import main, { helper } from "./fn.js";`,
      `import defaultKey from "./default_key.js";`,
      `import counter from "./counter.js";`,
      `import user from "./user.js";`,
      `import "./script.js";`,
      `import "./script.ts";`,
      `import priv from "./private.js";`,
      `import hashbang from "./hashbang.js";`,
      `const g = globalThis as Record<string, unknown>;`,
      `console.log(JSON.stringify({`,
      `  mapped, fn: [main(), helper()], defaultKey, counted: [counter.n, user.n, g.count],`,
      `  script: g.script, ts: g.ts, priv: priv.run("x"), hashbang,`,
      `}));`,
    ].join("\n"),
    // CommonJS main modules: the main guard, with and without exports.
    "cli.js": `#!/usr/bin/env node\nconst { basename } = require("node:path");\n` +
      `if (require.main === module) console.log("main:" + basename(__filename));\nmodule.exports = {};\n`,
    "guard.js": `const { basename } = require("node:path");\n` +
      `if (require.main === module) console.log("main:" + basename(__filename));\n`,
  });

  test("run once, whatever names them CommonJS, with the named exports Bun gives them", async () => {
    const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), "main.ts"], more);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      mapped: "helper",
      fn: ["main", "helper"],
      defaultKey: { default: "d", other: "o" },
      counted: [1, 1, 1],
      script: "string:string",
      ts: "string:string",
      priv: "private:x",
      hashbang: { ok: true },
    });
  });

  test.each(["cli.js", "guard.js"])("%s as the main module is require.main", async (entry) => {
    const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), entry], more);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(`main:${entry}\n`);
  });
});

describe("scripts imported as something else (Bun.build)", () => {
  test("a script the plugin resolves is bundled as that type, not as code", async () => {
    const snippet = `throw new Error("snippet.ts was bundled as code");\n`;
    const d = tree({
      "deno.json": { imports: { snippet: "./snippet.ts", data: "./data.json" } },
      "snippet.ts": snippet,
      "data.json": `{ "json": true }\n`,
      "main.ts": `import text from "snippet" with { type: "text" };\nimport data from "data" with { type: "json" };\n` +
        `import raw from "data" with { type: "json" };\nconsole.log(JSON.stringify([text, data, raw]));\n`,
    });
    const r = await Bun.build({
      entrypoints: [join(d, "main.ts")],
      target: "bun",
      throw: false,
      outdir: join(d, "out"),
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.logs.map(String)).toEqual([]);
    const ran = await run([join(d, "out/main.js")], d);
    expect(ran.stderr).toBe("");
    expect(JSON.parse(ran.stdout)).toEqual([snippet, { json: true }, { json: true }]);
  });

  test("a file Bun has another loader for is text too, through the import map as by a relative path", async () => {
    const files = { "a.css": "body { color: red }\n", "a.html": "<p>hi</p>\n", "a.md": "# hi\n", "a.svg": "<svg/>\n", "a.toml": "a = 1\n" };
    const names = Object.keys(files);
    const d = tree({
      ...files,
      "deno.json": { imports: { "@/": "./" } },
      "main.ts": names.flatMap((n, i) => [
        `import m${i} from "@/${n}" with { type: "text" };`,
        `import r${i} from "./${n}" with { type: "text" };`,
      ]).join("\n") + `\nconsole.log(JSON.stringify([[${names.map((_, i) => `m${i}`)}], [${names.map((_, i) => `r${i}`)}]]));\n`,
    });
    const r = await Bun.build({
      entrypoints: [join(d, "main.ts")],
      target: "bun",
      throw: false,
      outdir: join(d, "out"),
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.logs.map(String)).toEqual([]);
    const ran = await run([join(d, "out/main.js")], d);
    expect(ran.stderr).toBe("");
    expect(JSON.parse(ran.stdout)).toEqual([Object.values(files), Object.values(files)]);
  });
});

/** wasmbuild's glue for a Deno target, around `wasmBindgenLike()`. */
const wasmPackage = (name: string) => ({
  "package.json": { name, version: "1.0.0", type: "module", exports: { ".": "./glue.js" } },
  "glue.js": [
    `import * as wasm from "./mod.wasm";`,
    `export * from "./glue.internal.js";`,
    `import { __wbg_set_wasm } from "./glue.internal.js";`,
    `__wbg_set_wasm(wasm);`,
    `wasm.__wbindgen_start();`,
  ].join("\n"),
  "glue.internal.js": [
    `let wasm;`,
    `export function __wbg_set_wasm(v) { wasm = v; }`,
    `export function hello() { globalThis.started = (globalThis.started ?? 0) + 1; }`,
    `export function add(a, b) { return wasm.add(a, b); }`,
    `export function alias(a, b) { return wasm["add-alias"](a, b); }`,
    `export function hasMemory() { return wasm.memory instanceof WebAssembly.Memory; }`,
  ].join("\n"),
  // `./snippet.js` is imported by nothing but the binary, like a wasm-bindgen snippet.
  "mod.wasm": wasmBindgenLike([["./glue.internal.js", "hello"], ["./snippet.js", "snip"]]),
  "snippet.js": `globalThis.snippets = (globalThis.snippets ?? 0) + 1;\nexport function snip() {}\n`,
});

describe(".wasm imports (Bun.build)", () => {
  const dir = tree({
    "deno.json": { imports: { graph: "npm:fake-graph@1" } },
    ...under("local", wasmPackage("local")),
    ...under("node_modules/fake-graph", wasmPackage("fake-graph")),
    "bad.wasm": "not wasm",
    "main.ts": [
      `import { basename } from "node:path";`,
      `import * as local from "./local/glue.js";`,
      `import * as graph from "graph";`,
      `import file from "./local/mod.wasm" with { type: "file" };`,
      `console.log(JSON.stringify({`,
      `  local: [local.add(2, 3), local.alias(4, 5), local.hasMemory()],`,
      `  graph: [graph.add(1, 1), graph.alias(2, 2), graph.hasMemory()],`,
      `  started: (globalThis as { started?: number }).started,`,
      `  snippets: (globalThis as { snippets?: number }).snippets,`,
      `  file: /^mod-.*\\.wasm$/.test(basename(file)),`,
      `}));`,
    ].join("\n"),
    "broken.ts": `import * as w from "./bad.wasm";\nconsole.log(w);\n`,
  });

  test("are WebAssembly modules linked to their imports, as in Deno (wasm-bindgen's Deno glue)", async () => {
    const r = await Bun.build({
      entrypoints: [join(dir, "main.ts")],
      target: "bun",
      throw: false,
      outdir: join(dir, "out"),
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.logs.map(String)).toEqual([]);
    // Run from elsewhere: the binary is read from beside the bundle.
    const ran = await run([join(dir, "out/main.js")], tmpdir());
    expect(ran.stderr).toBe("");
    expect(JSON.parse(ran.stdout)).toEqual({
      local: [5, 9, true],
      graph: [2, 4, true],
      started: 2, // Once per package.
      snippets: 2, // Modules only the binary imports are loaded too.
      file: true, // With a `type`, an import is still what that type gives.
    });
  });

  test("stay Bun's when external, or when the output is not an ES module", async () => {
    for (const external of [["*.wasm"], ["./mod.wasm"]]) {
      const r = await Bun.build({
        entrypoints: [join(dir, "local/glue.js")],
        target: "bun",
        external,
        throw: false,
        plugins: [createDenoImportsPlugin()],
      });
      expect(r.success).toBe(true);
      const text = await r.outputs.find((o) => o.kind === "entry-point")!.text();
      expect(text).not.toContain("WebAssembly.instantiate");
    }
    const cjs = await Bun.build({
      entrypoints: [join(dir, "local/glue.js")],
      target: "bun",
      format: "cjs",
      throw: false,
      plugins: [createDenoImportsPlugin()],
    });
    expect(cjs.success).toBe(true);
    expect(await cjs.outputs.find((o) => o.kind === "entry-point")!.text()).not.toContain("WebAssembly.instantiate");
  });

  test("named by an import-map key that does not end in .wasm are modules too", async () => {
    const mapped = tree({
      "deno.json": { imports: { "wasm-mod": "./lib/mod.wasm" } },
      "lib/mod.wasm": wasmBindgenLike([]),
      "main.ts": `import * as w from "wasm-mod";\nconsole.log(JSON.stringify(w.add(2, 3)));\n`,
    });
    const r = await Bun.build({
      entrypoints: [join(mapped, "main.ts")],
      target: "bun",
      throw: false,
      outdir: join(mapped, "out"),
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.logs.map(String)).toEqual([]);
    const ran = await run([join(mapped, "out/main.js")], tmpdir());
    expect(ran.stderr).toBe("");
    expect(JSON.parse(ran.stdout)).toBe(5);
  });

  test("of a file that is not WebAssembly fail the build, naming it", async () => {
    const r = await Bun.build({
      entrypoints: [join(dir, "broken.ts")],
      target: "bun",
      throw: false,
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.success).toBe(false);
    expect(r.logs.map(String).join("\n")).toContain(`${join(dir, "bad.wasm")} is not a valid WebAssembly module`);
  });
});

describe("a script imported as something else and as a module (Bun.build)", () => {
  // Valid as a script and as JSON, so it can be imported as either.
  const both = `["not", "json", "alone"]\n`;
  const snippet = `import { helper } from "helper";\nexport const value: string = helper;\n`;
  const imports = [
    `import { value } from "snippet";`,
    `import text from "snippet" with { type: "text" };`,
    `import file from "snippet" with { type: "file" };`,
    `import json from "both" with { type: "json" };`,
    `import jsonText from "both" with { type: "text" };`,
    `import "both";`,
    `import relative from "./snippet.ts" with { type: "text" };`,
    `import { value as again } from "./snippet.ts";`,
  ];
  const use = `const dynamic = (await import("snippet", { with: { type: "text" } })).default;\n` +
    `console.log(JSON.stringify({ value, text, file, json, jsonText, relative, again, dynamic }));\n`;
  const dir = tree({
    "deno.json": { imports: { helper: "./helper.ts", snippet: "./snippet.ts", both: "./both.js" } },
    "helper.ts": `export const helper = "helper";\n`,
    "snippet.ts": snippet,
    "both.js": both,
    "module-first.ts": [...imports, use].join("\n"),
    "module-last.ts": [...imports.toReversed(), use].join("\n"),
  });

  test.each(["module-first", "module-last"])("loads each way in one bundle (%s)", async (name) => {
    const outdir = join(dir, `out-${name}`);
    const r = await Bun.build({
      entrypoints: [join(dir, `${name}.ts`)],
      target: "bun",
      throw: false,
      outdir,
      plugins: [createDenoImportsPlugin()],
    });
    expect(r.logs.map(String)).toEqual([]);
    const ran = await run([join(outdir, `${name}.js`)], tmpdir());
    expect(ran.stderr).toBe("");
    const got = JSON.parse(ran.stdout);
    expect(got).toEqual({
      value: "helper",
      text: snippet,
      file: expect.stringMatching(/^(?:.*[\\/])?snippet-[a-z0-9]+\.ts$/),
      json: ["not", "json", "alone"],
      jsonText: both,
      relative: snippet,
      again: "helper",
      dynamic: snippet,
    });
    expect(await Bun.file(join(outdir, basename(got.file))).text()).toBe(snippet);
  });
});

describe("scripts imported as something else (runtime)", () => {
  const snippet = `import { helper } from "helper";\n` +
    `const g = globalThis as { ran?: number };\ng.ran = (g.ran ?? 0) + 1;\nexport const value: string = helper;\n`;
  const dir = tree({
    "deno.json": { imports: { helper: "./helper.ts", snippet: "./snippet.ts" } },
    "helper.ts": `export const helper = "helper";\n`,
    // As a module it needs the import map; as text or a file it must not run.
    "snippet.ts": snippet,
    "asset.ts": `throw new Error("asset.ts was run");\n`,
    "lazy.js": `exports.text = (name) =>\n` +
      `  import("./" + name + ".ts", { with: { type: "text" } }).then((m) => m.default);\n`,
    "main.ts": [
      `import { basename } from "node:path";`,
      `import text from "./snippet.ts" with { type: "text" };`,
      `import mapped from "snippet" with { type: "text" };`,
      `import file from "./asset.ts" with { type: "file" };`,
      `import { value } from "./snippet.ts";`,
      `import lazy from "./lazy.js";`,
      `const dynamic = (await import("./snippet.ts", { with: { type: "text" } })).default;`,
      `console.log(JSON.stringify({`,
      `  text, mapped, dynamic, commonJs: await lazy.text("snippet"), file: basename(file), value,`,
      `  ran: (globalThis as { ran?: number }).ran,`,
      `}));`,
    ].join("\n"),
  });

  test("load as that type, and still as a module where they are imported as one", async () => {
    const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), "main.ts"], dir);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      text: snippet,
      mapped: snippet,
      dynamic: snippet,
      commonJs: snippet,
      file: "asset.ts",
      value: "helper",
      ran: 1,
    });
  });
});
