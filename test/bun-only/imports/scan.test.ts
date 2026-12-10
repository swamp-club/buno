// scanExtensionGraph: the local module graph, inline npm:/jsr: imports,
// import-map targets the graph uses, remote URLs and externals.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanExtensionGraph } from "../../../src/imports/mod.ts";
import { fixtures, project, wasmBindgenLike } from "./_fixtures.ts";

const scan = join(fixtures, "scan");
const rel = (files: string[]) => files.map((f) => f.slice(fixtures.length + 1).replaceAll("\\", "/"));
const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

/** A temporary project: `files` maps relative paths to contents (objects other than bytes are written as JSON). */
function tempProject(files: Record<string, string | Uint8Array | object>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-scan-")));
  temps.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(
      join(dir, path),
      typeof content === "string" || content instanceof Uint8Array ? content : JSON.stringify(content),
    );
  }
  return dir;
}

describe("scanExtensionGraph", () => {
  test("single-file extension without a deno.json", () => {
    const g = scanExtensionGraph(join(scan, "single/ext.ts"), { external: ["npm:zod*"] });
    expect(rel(g.files)).toEqual(["scan/single/ext.ts"]);
    // Subpaths are dropped, leading-slash forms normalized, type-only,
    // string-literal and external imports skipped.
    expect(g.specifiers).toEqual([
      "jsr:@fix/dual@2",
      "jsr:@fix/reexported@^0.3",
      "npm:buno-test-isodep@1",
      "npm:lazy-pkg@3.1.0",
    ]);
    expect(g.inline).toEqual(g.specifiers);
    expect(g.packages.map((p) => p.package)).toContainEqual({
      kind: "jsr",
      name: "@fix/dual",
      version: "2",
      subpath: "",
    });
    expect(g.remote).toEqual(["https://example.com/remote.ts"]);
    expect(g.configs).toEqual([]);
    expect(g.missing).toEqual([]);

    const withZod = scanExtensionGraph(join(scan, "single/ext.ts"));
    expect(withZod.specifiers).toContain("npm:zod@4");
    // An exact external entry.
    const exact = scanExtensionGraph(join(scan, "single/ext.ts"), { external: ["npm:zod@4"] });
    expect(exact.specifiers).not.toContain("npm:zod@4");
  });

  test("provided packages are skipped inline and as import-map targets; other mappings are followed", () => {
    const dir = tempProject({
      "deno.json": { imports: { z: "npm:zod@4", zod: "./shim.ts", other: "npm:other-pkg@1" } },
      "main.ts": 'import "npm:zod@3";\nimport "z";\nimport "z/v4/core";\nimport "zod";\nimport "other";\n',
      "shim.ts": 'export * from "npm:zod@4";\nimport "npm:shim-dep@2";\n',
    });
    const g = scanExtensionGraph(join(dir, "main.ts"), { provided: ["zod"] });
    expect(g.files).toEqual([join(dir, "main.ts"), join(dir, "shim.ts")]);
    expect(g.specifiers).toEqual(["npm:other-pkg@1", "npm:shim-dep@2"]);
  });

  test("follows relative static and dynamic imports through a cycle", () => {
    const g = scanExtensionGraph(join(scan, "graph/main.ts"));
    expect(rel(g.files)).toEqual([
      "scan/graph/main.ts",
      "scan/graph/lib/a.ts",
      "scan/graph/lib/b.ts",
      "scan/graph/shared/c.mts",
    ]);
    expect(g.specifiers).toEqual(["jsr:@fix/from-b@1.0.0", "npm:from-a@^1.2.0", "npm:from-c@2"]);
    expect(g.missing).toEqual([{ specifier: "./missing.ts", importer: join(scan, "graph/main.ts") }]);
    const fromB = g.packages.find((p) => p.key === "jsr:@fix/from-b@1.0.0")!;
    expect(fromB.importer).toBe(join(scan, "graph/lib/b.ts"));
  });

  test("several entries share one graph", () => {
    const g = scanExtensionGraph([join(scan, "graph/lib/b.ts"), join(scan, "single/ext.ts")], { config: false });
    expect(g.specifiers).toContain("jsr:@fix/from-b@1.0.0");
    expect(g.specifiers).toContain("npm:lazy-pkg@3.1.0");
  });

  test("import-map targets the graph uses, by scope and workspace member", () => {
    const g = scanExtensionGraph(join(scan, "withconfig/main.ts"), { external: ["host-zod"] });
    expect(rel(g.files)).toEqual([
      "scan/withconfig/main.ts",
      "scan/withconfig/local/x.ts",
      "scan/withconfig/member/mod.ts",
    ]);
    expect(g.specifiers).toEqual([
      "jsr:@fix/dual@1.0.0", // "@fix/dual/sub" through the implicit subpath of "@fix/dual"
      "npm:buno-test-isodep@1", // the ./local/ scope
      "npm:buno-test-isodep@2.0.0", // the member's own imports
      "npm:buno-test-isodep@^2", // root imports
      "npm:deep@1",
    ]);
    expect(g.inline).toEqual(["npm:deep@1"]);
    expect(g.packages.find((p) => p.key === "npm:buno-test-isodep@^2")?.via).toBe("import-map");
    expect(g.remote).toEqual(["https://example.com/mapped.ts"]);
    expect(g.bare).toEqual(["bare-unmapped"]);
    expect(rel(g.configs)).toEqual([
      "scan/withconfig/deno.jsonc",
      "scan/withconfig/member/deno.json",
    ]);
    // "unused" is never imported; "host-zod" is external.
    expect(g.specifiers.some((s) => s.includes("never-used") || s.includes("zod"))).toBe(false);
  });

  test("config: false ignores the import map", () => {
    const g = scanExtensionGraph(join(scan, "withconfig/main.ts"), { config: false });
    expect(g.specifiers).toEqual(["jsr:@fix/member@1"]);
    expect(g.bare).toContain("isodep");
  });

  test("the deno.jsonc workspace fixture", () => {
    const g = scanExtensionGraph(join(project, "src/main.ts"));
    expect(g.specifiers).toEqual([
      "jsr:@fix/tool@1",
      "jsr:@std/path@^1.1.4",
      "npm:@marcbachmann/cel-js@7.6.1",
      "npm:fallback-npm@3",
      "npm:react@^19.2.5",
    ]);
    expect(g.inline).toEqual(["jsr:@fix/tool@1", "npm:fallback-npm@3"]);
    // The type-only import of npm:does-not-exist is not a dependency.
    expect(g.specifiers.some((s) => s.includes("does-not-exist"))).toBe(false);
    expect(g.files).toContain(join(project, "packages/scoring/source/imports.ts"));
  });

  test("Deno's prefix rules: the longest key wins, implicit npm:/jsr: subpaths included", () => {
    const dir = tempProject({
      "deno.json": {
        imports: {
          "@ui/kit": "npm:ui-kit@1",
          "@ui/kit/icons": "npm:ui-icons@2",
          "@std/": "./vendor/std/",
          "@std/path": "jsr:@std/path@1",
          foo: "npm:foo@1/sub",
        },
      },
      "ext.ts": 'import "@ui/kit/icons/arrow";\nimport "@std/path/posix";\nimport "foo/x";\n',
    });
    // The resolver asks for npm:ui-icons@2/arrow, jsr:@std/path@1/posix and npm:foo@1/sub/x.
    expect(scanExtensionGraph(join(dir, "ext.ts")).specifiers).toEqual([
      "jsr:@std/path@1",
      "npm:foo@1",
      "npm:ui-icons@2",
    ]);
  });

  test("an import-map entry beats a workspace member name", () => {
    const dir = tempProject({
      "deno.json": { workspace: ["./lib"], imports: { "@my/lib": "npm:my-lib@3" } },
      "lib/deno.json": { name: "@my/lib", exports: "./mod.ts" },
      "lib/mod.ts": 'import "npm:only-in-member@1";\n',
      "ext.ts": 'import "@my/lib";\n',
    });
    const g = scanExtensionGraph(join(dir, "ext.ts"));
    expect(g.specifiers).toEqual(["npm:my-lib@3"]);
    expect(g.files).toEqual([join(dir, "ext.ts")]);
  });

  test("JSX: the runtime deno.json's compilerOptions name, not Bun's default", () => {
    const tsx = "export const App = () => <div>hi</div>;\n";
    const preact = tempProject({
      "deno.json": { compilerOptions: { jsx: "react-jsx", jsxImportSource: "npm:preact@10" } },
      "ext.tsx": tsx,
    });
    const g = scanExtensionGraph(join(preact, "ext.tsx"));
    expect(g.specifiers).toEqual(["npm:preact@10"]);
    expect(g.bare).toEqual([]);
    // Through the import map, and react-jsxdev's dev runtime.
    const mapped = tempProject({
      "deno.json": {
        compilerOptions: { jsx: "react-jsxdev", jsxImportSource: "preact" },
        imports: { "preact/": "npm:/preact@10.1/" },
      },
      "ext.tsx": tsx,
    });
    expect(scanExtensionGraph(join(mapped, "ext.tsx")).specifiers).toEqual(["npm:preact@10.1"]);
    // Deno's default (classic React.createElement) imports nothing; React is imported by the module itself.
    const classic = tempProject({ "ext.tsx": 'import React from "npm:react@18";\n' + tsx });
    const c = scanExtensionGraph(join(classic, "ext.tsx"));
    expect(c.specifiers).toEqual(["npm:react@18"]);
    expect(c.bare).toEqual([]);
  });

  test("externals follow Bun.build's rules: an entry covers its subpaths", () => {
    const dir = tempProject({ "ext.ts": 'import "zod";\nimport "zod/v4";\nimport "npm:zod@4/mini";\n' });
    const g = scanExtensionGraph(join(dir, "ext.ts"), { external: ["zod", "npm:zod@4"] });
    expect(g.specifiers).toEqual([]);
    expect(g.bare).toEqual([]);
  });

  test("a script imported as text or a file is data: neither parsed nor followed", () => {
    const dir = tempProject({
      "ext.ts": [
        'import template from "./template.ts" with { type: "text" };',
        'import worker from "./worker.ts" with { type: "file" };',
        'import both from "./both.ts" with { type: "text" };',
        'import { run } from "./both.ts";',
        'import pkg from "npm:data-pkg@1/data.json" with { type: "json" };',
        'import gone from "./gone.ts" with { type: "text" };',
      ].join("\n"),
      // Not TypeScript at all.
      "template.ts": "export const {{name}} = {{value}};\n",
      "worker.ts": 'import "npm:worker-only@1";\n',
      "both.ts": 'import "npm:both-dep@2";\nexport const run = 1;\n',
    });
    const g = scanExtensionGraph(join(dir, "ext.ts"));
    expect(g.files).toEqual([join(dir, "ext.ts"), join(dir, "both.ts")]);
    // A package imported as data is still a package to install.
    expect(g.specifiers).toEqual(["npm:both-dep@2", "npm:data-pkg@1"]);
    expect(g.missing).toEqual([{ specifier: "./gone.ts", importer: join(dir, "ext.ts") }]);
  });

  test("a .wasm module's imports are followed, as in Deno; a .wasm imported as a file is data", () => {
    const dir = tempProject({
      "deno.json": { imports: { mapped: "npm:mapped-dep@2" } },
      "ext.ts": [
        'import * as wasm from "./lib/mod.wasm";',
        'import asset from "./lib/data.wasm" with { type: "file" };',
      ].join("\n"),
      "lib/mod.wasm": wasmBindgenLike([["./snippet.js", "a"], ["mapped", "b"], ["npm:inline-dep@3", "c"], ["./snippet.js", "d"]]),
      // Imported by nothing but the binary, like a wasm-bindgen snippet.
      "lib/snippet.js": 'import "npm:snippet-dep@1";\nexport function a() {}\nexport function d() {}\n',
      "lib/data.wasm": wasmBindgenLike([["./never.js", "x"]]),
      "lib/never.js": 'import "npm:never-dep@1";\n',
    });
    const g = scanExtensionGraph(join(dir, "ext.ts"));
    expect(g.files).toEqual([join(dir, "ext.ts"), join(dir, "lib/mod.wasm"), join(dir, "lib/snippet.js")]);
    expect(g.specifiers).toEqual(["npm:inline-dep@3", "npm:mapped-dep@2", "npm:snippet-dep@1"]);
    expect(g.missing).toEqual([]);
  });

  test("a .wasm imported with any type is not a module", () => {
    const dir = tempProject({
      "ext.ts": 'import b from "./x.wasm" with { type: "bytes" };\n',
      "x.wasm": "not wasm",
    });
    const g = scanExtensionGraph(join(dir, "ext.ts"));
    expect(g.files).toEqual([join(dir, "ext.ts")]);
    expect(g.missing).toEqual([]);
  });

  test("a .wasm module that is not WebAssembly throws, naming it", () => {
    const dir = tempProject({ "ext.ts": 'import * as w from "./bad.wasm";\n', "bad.wasm": "not wasm" });
    expect(() => scanExtensionGraph(join(dir, "ext.ts"))).toThrow(
      `scanExtensionGraph: ${join(dir, "bad.wasm")} is not a valid WebAssembly module`,
    );
  });

  test("a #! line is not a parse error", () => {
    const dir = tempProject({ "ext.ts": '#!/usr/bin/env -S deno run --allow-net\nimport "npm:zod@4";\n' });
    expect(scanExtensionGraph(join(dir, "ext.ts")).specifiers).toEqual(["npm:zod@4"]);
  });

  test("a missing entry throws", () => {
    expect(() => scanExtensionGraph(join(scan, "nope.ts"))).toThrow(/not a script file/);
  });
});
