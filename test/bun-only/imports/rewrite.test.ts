// Runtime-mode source rewriting: only literals in import positions that the
// module really imports change, and line structure is preserved.

import { describe, expect, test } from "bun:test";
import { findDynamicImportCalls, findImportLiterals, loaderFor, rewriteImports } from "../../../src/imports/rewrite.ts";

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
