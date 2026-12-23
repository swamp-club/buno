// Runtime-mode source rewriting: only literals in import positions that the
// module really imports change, and line structure is preserved.

import { describe, expect, test } from "bun:test";
import {
  findDynamicImportCalls,
  findImportLiterals,
  hasModuleSyntax,
  importTypeAttributes,
  loaderFor,
  rewriteImports,
  scanImportedSpecifiers,
} from "../../../src/imports/rewrite.ts";

const values = (src: string) => findImportLiterals(src).map((l) => [l.value, l.dynamic]);

describe("findImportLiterals", () => {
  test("static, side-effect, re-export, type and dynamic imports", () => {
    const src = `
import a from "a";
import * as b from 'b';
import { c } from "c" with { type: "json" };
import "d";
export { e } from "e";
export * from "f";
import type { G } from "g";
const h = await import("h");
const i = import(
  /* comment */ "i", { with: { type: "json" } }
);
`;
    expect(values(src)).toEqual([
      ["a", false],
      ["b", false],
      ["c", false],
      ["d", false],
      ["e", false],
      ["f", false],
      ["g", false],
      ["h", true],
      ["i", true],
    ]);
  });

  test("ignores strings outside import positions", () => {
    const src = `
// import x from "c1";
/* import x from "c2"; */
const s = "c3";
const o = { from: "c4", import: "c5" };
const t = \`import x from "c6" \${"c7"} \${{ a: "c8" }.a} \`;
const r = /from "c9"/g;
const q = a / 2 / b; import z from "real";
obj.import("c10");
x.from; "c11";
declare module "c12" {}
`;
    expect(values(src)).toEqual([["real", false]]);
  });

  test("a literal with escapes is reported without a value", () => {
    expect(findImportLiterals('import x from "a\\x62";').map((l) => l.value)).toEqual([undefined]);
  });

  test("template substitutions nest", () => {
    const src = "const t = `a${`b${'c'}`}`;\nimport y from \"after\";";
    expect(values(src)).toEqual([["after", false]]);
  });

  test("a dynamic import of a template literal without substitutions is a literal", () => {
    const src = 'const a = await import(`mylib`);\nconst b = import(`./x/${name}.ts`);\nconst c = `import("no")`;\n';
    expect(values(src)).toEqual([["mylib", true]]);
  });

  test("JSX text is not code: /*, //, quotes and backticks in it hide nothing", () => {
    const src = [
      'import a from "a";',
      "export const V = () => (",
      '  <section className="x" data-n={1 / 2}>',
      "    <p>Matches files like src/*.ts and lib/*.js</p>",
      "    <p>See http://example.com, it's `fine` {`t${1}`}</p>",
      "    <>{items.map((i) => <Item key={i} {...props} />)}</>",
      "  </section>",
      ");",
      'const m = await import("mylib");',
      "const ratio = a / 2; // after JSX, / is division",
      'export { b } from "b";',
    ].join("\n");
    expect(findImportLiterals(src, { jsx: true }).map((l) => l.value)).toEqual(["a", "mylib", "b"]);
  });

  test("TypeScript generics in .tsx are not mistaken for JSX", () => {
    const src = [
      "const id = <T,>(x: T) => x;",
      "const f = <T extends object>(x: T) => x;",
      "let g: <T>(x: T) => T = (x) => x;",
      "const n = a < b ? 1 : 2;",
      'const m = await import("after");',
    ].join("\n");
    expect(findImportLiterals(src, { jsx: true }).map((l) => l.value)).toEqual(["after"]);
  });
});

describe("the type import attribute", () => {
  const types = (src: string) => findImportLiterals(src).map((l) => [l.value, l.type]);

  test("is read from a with (or assert) clause and from a call's options", () => {
    const src = [
      'import a from "a" with { type: "text" };',
      "import b from 'b' assert { type: 'json' };",
      'export * as c from "c" with { "type": "file" };',
      'import d from "d" with { other: "x", type: "toml", };',
      'const e = await import("e", { with: { type: "text" } });',
      'const f = await import(`f`, { "with": { "type": "yaml" } });',
      'import "g" with { type: "css" };',
    ].join("\n");
    expect(types(src)).toEqual([
      ["a", "text"],
      ["b", "json"],
      ["c", "file"],
      ["d", "toml"],
      ["e", "text"],
      ["f", "yaml"],
      ["g", "css"],
    ]);
  });

  test("is not taken from anything else", () => {
    const src = [
      'import a from "a";',
      'const o = { type: "text" };',
      'import b from "b"',
      'with_({ type: "text" });',
      'const c = await import("c", { with: { type: kind } });',
      'const d = await import("d", options);',
      // Bun ignores assert in a call.
      'const e = await import("e", { assert: { type: "text" } });',
      'const f = await import("f");',
      'const g = { with: { type: "text" } };',
      'import h from "h" with { other: "text" };',
    ].join("\n");
    expect(types(src)).toEqual(["a", "b", "c", "d", "e", "f", "h"].map((v) => [v, undefined]));
  });

  test("importTypeAttributes: the type every import of a specifier shares", () => {
    const src = [
      'import a from "a" with { type: "text" };',
      'const a2 = await import("a", { with: { type: "text" } });',
      'import b from "b" with { type: "text" };',
      'import { run } from "b";',
      'import c from "c";',
    ].join("\n");
    expect([...importTypeAttributes(src)]).toEqual([["a", "text"], ["b", undefined], ["c", undefined]]);
  });
});

describe("findDynamicImportCalls", () => {
  test("every import( call, and whether its argument is a literal", () => {
    const src =
      'await import("a");\nawait import(`b`);\nawait import(name);\nawait import(`./${x}.ts`, { with: {} });\nobj.import(z);\nimport.meta.url;\n';
    expect(findDynamicImportCalls(src).map((c) => [src.slice(c.start, c.end), c.literal])).toEqual([
      ["import(", true],
      ["import(", true],
      ["import(", false],
      ["import(", false],
    ]);
  });

  test("a literal that is only part of the specifier makes a computed import", () => {
    const src = 'import("./l/" + lang + ".ts");\nimport("a".concat(b));\nimport("c" as string);\nimport("d"!, {});\n';
    expect(findDynamicImportCalls(src).map((c) => c.literal)).toEqual([false, false, true, true]);
    expect(findImportLiterals(src).map((l) => l.value)).toEqual(["c", "d"]);
  });

  test("a method named import is not a call", () => {
    const src = [
      "class A { async import(spec: string) { return import(spec); } }",
      "const o = { a: 1, import(x) { return x; } };",
      "interface L { import(spec: string): Promise<unknown>; }",
      "abstract class B { abstract import(spec: string): void; }",
      'const m = cond ? import(a) : import("b");',
    ].join("\n");
    expect(findDynamicImportCalls(src).map((c) => [src.slice(c.end, c.end + 4), c.literal])).toEqual([
      ["spec", false],
      ["a) :", false],
      ['"b")', true],
    ]);
  });

  test("a typed method named import is not a call wherever it stands among the members", () => {
    const src = [
      'const o = { name: "x", import(spec: string): Promise<unknown> { return load(spec); } };',
      "class A {\n  cache = new Map()\n  import(spec: string): void {}\n}",
      "class B {\n  name: string\n  import(spec: string): void {}\n}",
      "class C { @dec import(spec: string): void {} }",
      // The middle and the end of a conditional stay calls.
      "const m = a ? b ? import(x) : import(y) : await import(z);",
      "const n = a ? await import(x) : 0;",
    ].join("\n");
    expect(findDynamicImportCalls(src).map((c) => src.slice(c.end, c.end + 1))).toEqual(["x", "y", "z", "x"]);
  });

  test("a private method named #import is neither a call nor an import position", () => {
    const src = 'class L { #import(x) { return x; } run() { return this.#import("./a.ts"); } }\nimport "./a.ts";\n';
    expect(findDynamicImportCalls(src)).toEqual([]);
    expect(findImportLiterals(src).map((l) => [l.value, l.dynamic])).toEqual([["./a.ts", false]]);
  });

  test("a regular expression after the head of if / while / for is not a call", () => {
    const src = [
      "if (s) /^import(\\w*)/.test(s) && n++;",
      "while (i--) /import(x)/.exec(s);",
      "for (const l of ls) /import(y)/.test(l);",
      "for await (const l of ls) /import(z)/.test(l);",
      // A `/` after any other `)` divides.
      "const q = f(a) / import(b);",
    ].join("\n");
    expect(findDynamicImportCalls(src).map((c) => src.slice(c.end, c.end + 1))).toEqual(["b"]);
  });
});

describe("rewriteImports", () => {
  const map: Record<string, string> = { "npm:x@1": "/abs/x.js", greet: "/abs/greet's.ts" };
  const resolve = (s: string) => map[s];

  test("rewrites imported specifiers and nothing else, keeping line numbers", () => {
    const src = `import { x } from "npm:x@1";
const s = "npm:x@1"; // import "npm:x@1"
export { greet } from 'greet';
const d = await import("npm:x@1");
`;
    const out = rewriteImports(src, "ts", resolve) as string;
    expect(out).toBe(`import { x } from "/abs/x.js";
const s = "npm:x@1"; // import "npm:x@1"
export { greet } from "/abs/greet's.ts";
const d = await import("/abs/x.js");
`);
    expect(out.split("\n").length).toBe(src.split("\n").length);
  });

  test("leaves type-only imports (Bun elides them) and unmapped specifiers", () => {
    const src = 'import type { T } from "npm:x@1";\nimport { y } from "./y.ts";\nexport const v: T = y;\n';
    expect(rewriteImports(src, "ts", resolve)).toBeUndefined();
  });

  test("returns undefined for unparsable source (Bun reports the error)", () => {
    expect(rewriteImports('import { from "npm:x@1"', "ts", resolve)).toBeUndefined();
  });

  test("is asynchronous only when the resolver is", async () => {
    const src = 'import "npm:x@1";\n';
    const out = rewriteImports(src, "js", (s) => Promise.resolve(map[s]));
    expect(out).toBeInstanceOf(Promise);
    expect(await out).toBe('import "/abs/x.js";\n');
  });

  test("rewrites imports after JSX text that looks like a comment, and template-literal dynamic imports", () => {
    const src =
      'export const el = <p>src/*.ts</p>;\nconst a = await import("greet");\nconst b = await import(`npm:x@1`);\n';
    expect(rewriteImports(src, "tsx", resolve)).toBe(
      'export const el = <p>src/*.ts</p>;\nconst a = await import("/abs/greet\'s.ts");\nconst b = await import("/abs/x.js");\n',
    );
  });

  test("dynamicImport replaces the import( of computed dynamic imports only", () => {
    const src = 'const a = await import("npm:x@1");\nconst b = await import(n, { with: { type: "json" } });\n';
    expect(rewriteImports(src, "ts", resolve, { dynamicImport: 'h("/m.ts", ' })).toBe(
      'const a = await import("/abs/x.js");\nconst b = await h("/m.ts", n, { with: { type: "json" } });\n',
    );
    expect(rewriteImports("const b = await import(n);\n", "ts", resolve)).toBeUndefined();
  });

  test("a specifier built from an imported literal is computed, and a method named import is left alone", () => {
    const src = 'import "greet";\nexport const f = (q: string) => import("greet" + q);\n' +
      "export class L { async import(s: string) { return s; } }\n";
    expect(rewriteImports(src, "ts", resolve, { dynamicImport: "h(" })).toBe(
      'import "/abs/greet\'s.ts";\nexport const f = (q: string) => h("greet" + q);\n' +
        "export class L { async import(s: string) { return s; } }\n",
    );
  });

  test("a literal with escapes is resolved when it runs, like a computed specifier", () => {
    const src = 'const a = await import("./a\\u002ets");\nconst b = await import("npm:x@1");\n';
    expect(rewriteImports(src, "ts", resolve, { dynamicImport: "h(" })).toBe(
      'const a = await h("./a\\u002ets");\nconst b = await import("/abs/x.js");\n',
    );
  });

  test("a literal with escapes is rewritten like any other when asked to", () => {
    const src = String.raw`import a from "\x61\u0062\u{63}\'\/\
d"; const l = () => import('\x61');`;
    const seen: string[] = [];
    const out = rewriteImports(src, "ts", (s) => (seen.push(s), s.toUpperCase()), { escapes: true });
    expect(seen).toEqual(["abc'/d", "a"]);
    expect(out).toBe(`import a from "ABC'/D"\n; const l = () => import("A");`);
  });

  test("a #! line hides nothing: the imports after it are rewritten", () => {
    const src = '#!/usr/bin/env -S deno run --allow-read="./data"\nimport { x } from "npm:x@1";\n';
    expect(scanImportedSpecifiers(src, "ts")).toEqual(new Set(["npm:x@1"]));
    expect(rewriteImports(src, "ts", resolve)).toBe(
      '#!/usr/bin/env -S deno run --allow-read="./data"\nimport { x } from "/abs/x.js";\n',
    );
    expect(hasModuleSyntax(src, "ts")).toBe(true);
    expect(hasModuleSyntax('#!/usr/bin/env node\nconst fs = require("node:fs");\n', "js")).toBe(false);
  });

  test("gives the resolver each import's type attribute, once per specifier and type", () => {
    const src = 'import t from "greet" with { type: "text" };\nimport { greet } from "greet";\n' +
      'const d = await import("greet", { with: { type: "text" } });\nimport u from "./u.ts" with { type: "file" };\n';
    const seen: [string, string | undefined][] = [];
    const out = rewriteImports(src, "ts", (s, type) => {
      seen.push([s, type]);
      return type === undefined ? map[s] : `${s}?${type}`;
    });
    expect(seen).toEqual([["greet", "text"], ["greet", undefined], ["./u.ts", "file"]]);
    expect(out).toBe(
      'import t from "greet?text" with { type: "text" };\nimport { greet } from "/abs/greet\'s.ts";\n' +
        'const d = await import("greet?text", { with: { type: "text" } });\n' +
        'import u from "./u.ts?file" with { type: "file" };\n',
    );
  });

  test("tsx and jsx sources", () => {
    const src = 'import { x } from "npm:x@1";\nexport const el = <div title="npm:x@1">{x}</div>;\n';
    expect(rewriteImports(src, "tsx", resolve)).toBe(
      'import { x } from "/abs/x.js";\nexport const el = <div title="npm:x@1">{x}</div>;\n',
    );
  });
});

describe("loaderFor", () => {
  test.each([
    ["a.ts", "ts"],
    ["a.mts", "ts"],
    ["a.cts", "ts"],
    ["a.tsx", "tsx"],
    ["a.js", "js"],
    ["a.mjs", "js"],
    ["a.cjs", "js"],
    ["a.jsx", "jsx"],
    ["a.json", undefined],
    ["Makefile", undefined],
  ])("%s → %s", (path, loader) => {
    expect(loaderFor(path)).toBe(loader as never);
  });
});
