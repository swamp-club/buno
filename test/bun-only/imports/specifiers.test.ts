// npm:/jsr: specifier parsing and the alias names derived from it.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  aliasName,
  canonicalKey,
  jsrNpmName,
  npmInstallTarget,
  type PackageSpecifier,
  parsePackageSpecifier,
} from "../../../src/imports/specifiers.ts";

function p(spec: string): PackageSpecifier {
  const parsed = parsePackageSpecifier(spec);
  if (!parsed) throw new Error(`did not parse: ${spec}`);
  return parsed;
}

describe("parsePackageSpecifier", () => {
  test.each(
    [
      ["npm:zod", { kind: "npm", name: "zod", version: undefined, subpath: "" }],
      ["npm:zod@4", { kind: "npm", name: "zod", version: "4", subpath: "" }],
      ["npm:zod@4/mini", { kind: "npm", name: "zod", version: "4", subpath: "/mini" }],
      ["npm:/zod@^4.1.0/v4/core", { kind: "npm", name: "zod", version: "^4.1.0", subpath: "/v4/core" }],
      ["npm:react@^19.2.5/jsx-runtime", { kind: "npm", name: "react", version: "^19.2.5", subpath: "/jsx-runtime" }],
      ["npm:@marcbachmann/cel-js@7.6.1", { kind: "npm", name: "@marcbachmann/cel-js", version: "7.6.1", subpath: "" }],
      ["npm:@types/node", { kind: "npm", name: "@types/node", version: undefined, subpath: "" }],
      ["npm:@scope/pkg/sub/path.js", { kind: "npm", name: "@scope/pkg", version: undefined, subpath: "/sub/path.js" }],
      ["npm:foo@>=1.2.0", { kind: "npm", name: "foo", version: ">=1.2.0", subpath: "" }],
      ["npm:foo@", { kind: "npm", name: "foo", version: undefined, subpath: "" }],
      ["npm:foo/", { kind: "npm", name: "foo", version: undefined, subpath: "" }],
      ["jsr:@std/path", { kind: "jsr", name: "@std/path", version: undefined, subpath: "" }],
      ["jsr:@std/path@1.1.4", { kind: "jsr", name: "@std/path", version: "1.1.4", subpath: "" }],
      ["jsr:@std/path@^1.1.4/posix", { kind: "jsr", name: "@std/path", version: "^1.1.4", subpath: "/posix" }],
      ["jsr:/@std/path@1/posix/join", { kind: "jsr", name: "@std/path", version: "1", subpath: "/posix/join" }],
    ] as const,
  )("%s", (spec, expected) => {
    expect(parsePackageSpecifier(spec)).toEqual({ ...expected });
  });

  test.each([
    "zod",
    "@std/path",
    "./npm:zod",
    "jsr:std/path",
    "jsr:path",
    "npm:",
    "npm:@scope",
    "npm:@scope/",
    "https://esm.sh/zod",
    "node:fs",
  ])("rejects %s", (spec) => {
    expect(parsePackageSpecifier(spec)).toBeUndefined();
  });
});

describe("canonicalKey", () => {
  test("drops the subpath and the leading slash", () => {
    expect(canonicalKey(p("npm:zod@4/mini"))).toBe("npm:zod@4");
    expect(canonicalKey(p("jsr:/@std/path@1.1.4/posix"))).toBe("jsr:@std/path@1.1.4");
    expect(canonicalKey(p("npm:@scope/pkg/sub"))).toBe("npm:@scope/pkg");
  });
});

describe("aliasName", () => {
  const sha8 = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 8);

  test("contract examples", () => {
    expect(aliasName(p("npm:foo@1"))).toBe("__buno_npm_foo_1");
    expect(aliasName(p("jsr:@std/path@1.1.4"))).toBe("__buno_jsr_std__path_1_1_4");
    expect(aliasName(p("npm:@marcbachmann/cel-js@7.6.1"))).toBe("__buno_npm_marcbachmann__cel-js_7_6_1");
    expect(aliasName(p("npm:foo"))).toBe("__buno_npm_foo_latest");
    expect(aliasName(p("npm:foo@1/sub"))).toBe(aliasName(p("npm:foo@1")));
  });

  test("appends a hash when the mapping could be lossy", () => {
    expect(aliasName(p("npm:zod@^4.6.7"))).toBe(`__buno_npm_zod__4_6_7_${sha8("npm:zod@^4.6.7")}`);
    expect(aliasName(p("npm:foo@latest"))).toBe(`__buno_npm_foo_latest_${sha8("npm:foo@latest")}`);
    expect(aliasName(p("npm:a_b@1"))).toBe(`__buno_npm_a_b_1_${sha8("npm:a_b@1")}`);
    expect(aliasName(p("npm:JSONStream@1"))).toBe(`__buno_npm_jsonstream_1_${sha8("npm:JSONStream@1")}`);
  });

  test("is injective over keys that would otherwise collide", () => {
    const specs = [
      "npm:foo@1.2",
      "npm:foo@1-2",
      "npm:foo@~1.2",
      "npm:foo@^1.2",
      "npm:foo",
      "npm:foo@latest",
      "npm:a__b@1",
      "npm:@a/b@1",
      "jsr:@a/b@1",
      "npm:jsonstream@1",
      "npm:JSONStream@1",
    ];
    const names = specs.map((s) => aliasName(p(s)));
    expect(new Set(names).size).toBe(specs.length);
  });

  test("a version whose tail looks like a hash suffix is hashed too", () => {
    // `npm:JSONStream@1.140` is hashed (uppercase); when its 8 hex digits are all
    // decimal, a non-lossy `1.140.<those digits>` must not produce the same alias.
    let digits: string | undefined;
    let lossy = "";
    for (let i = 0; digits === undefined; i++) {
      const key = `npm:JSONStream@1.${i}`;
      if (/^\d{8}$/.test(sha8(key))) {
        digits = sha8(key);
        lossy = key;
      }
    }
    const twin = `npm:jsonstream@${lossy.slice("npm:JSONStream@".length)}.${digits}`;
    expect(aliasName(p(twin))).not.toBe(aliasName(p(lossy)));
    expect(aliasName(p(twin))).toBe(`${aliasName(p(lossy))}_${sha8(twin)}`);
    expect(aliasName(p("npm:foo@12345678"))).toBe(`__buno_npm_foo_12345678_${sha8("npm:foo@12345678")}`);
    expect(aliasName(p("npm:foo@1.1234567"))).toBe("__buno_npm_foo_1_1234567");
  });

  test("produces valid npm package names", () => {
    for (const s of ["npm:zod@^4.6.7", "jsr:@std/path@>=1 <2", "npm:@Scope/Pkg@1.0.0-RC.1", "npm:foo"]) {
      const name = aliasName(p(s));
      expect(name).toMatch(/^[a-z0-9_][a-z0-9._-]*$/);
      expect(name.length).toBeLessThanOrEqual(214);
    }
  });
});

describe("jsrNpmName / npmInstallTarget", () => {
  test("jsr names map into the @jsr scope", () => {
    expect(jsrNpmName("@std/path")).toBe("@jsr/std__path");
    expect(jsrNpmName("@fix/dual")).toBe("@jsr/fix__dual");
  });

  test("install targets", () => {
    expect(npmInstallTarget(p("npm:zod@4/mini"))).toBe("npm:zod@4");
    expect(npmInstallTarget(p("npm:@marcbachmann/cel-js@7.6.1"))).toBe("npm:@marcbachmann/cel-js@7.6.1");
    expect(npmInstallTarget(p("npm:foo"))).toBe("npm:foo@latest");
    expect(npmInstallTarget(p("jsr:@std/path@^1.1.4/posix"))).toBe("npm:@jsr/std__path@^1.1.4");
    expect(npmInstallTarget(p("jsr:@std/path"))).toBe("npm:@jsr/std__path@latest");
  });
});
