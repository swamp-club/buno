// `undici` is the installed npm package, not the module Bun has under that name
// (src/imports/undici.ts), at runtime and in Bun.build. The packages are stand-ins
// that name themselves; Bun's module is told by its `Agent`, which has no marker.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDenoImportsPlugin } from "../../../src/imports/mod.ts";
import { redirectUndici } from "../../../src/imports/undici.ts";
import { repo, run } from "./_fixtures.ts";

const preload = join(repo, "src/imports.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "buno-undici-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(files: Record<string, string | object>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
  }
}

/** A stand-in for undici: CommonJS with a `main`, as the package is. */
const undici = (dir: string, version: string) => ({
  [`${dir}/package.json`]: { name: "undici", version, main: "index.js" },
  [`${dir}/index.js`]: `class Agent {}\nAgent.from = "npm ${version}";\nmodule.exports.Agent = Agent;\n`,
});
const FROM = `(m) => (m.Agent ?? m.default?.Agent)?.from ?? "bun"`;

beforeAll(() => {
  write({
    ...undici("app/node_modules/undici", "8.0.0"),
    // An ES module package, reached only through another package.
    "app/node_modules/outer/package.json": { name: "outer", version: "1.0.0", type: "module", main: "index.js", dependencies: { esm: "1" } },
    "app/node_modules/outer/index.js": `export { default, untouched } from "esm";\n`,
    "app/node_modules/esm/package.json": { name: "esm", version: "1.0.0", type: "module", main: "index.js", dependencies: { undici: "8" } },
    "app/node_modules/esm/index.js": `import { Agent } from "undici";\nimport * as all from "undici";\nexport const untouched = 'import "undici"';\n` +
      `export default { named: Agent.from ?? "bun", star: (${FROM})(all), dynamic: (${FROM})(await import("undici")) };\n`,
    // CommonJS, with an own, older version.
    "app/node_modules/cjs/package.json": { name: "cjs", version: "1.0.0", main: "index.js", dependencies: { undici: "5" } },
    "app/node_modules/cjs/index.js": `exports.from = (${FROM})(require("undici"));\nexports.resolved = require.resolve("undici");\n`,
    ...undici("app/node_modules/cjs/node_modules/undici", "5.0.0"),
    "app/node_modules/dotcjs/package.json": { name: "dotcjs", version: "1.0.0", main: "index.cjs", dependencies: { undici: "8" } },
    "app/node_modules/dotcjs/index.cjs": `exports.from = (${FROM})(require("undici"));\n`,
    "app/main.ts": `import { Agent } from "undici";
import type { Dispatcher } from "undici";
import esm, { untouched } from "outer";
import cjs from "cjs";
import dotcjs from "dotcjs";
const from: (m: any) => string = ${FROM};
const name = ["und", "ici"].join("");
console.log(JSON.stringify({
  local: from({ Agent }), dynamic: from(await import("undici")), computed: from(await import(name)),
  esm, untouched, cjs: cjs.from, dotcjs: dotcjs.from,
}));
`,
    "app/local.js": `const { Agent } = require("undici");
module.exports = { required: Agent.from ?? "bun" };
import("undici").then((m) => console.log(JSON.stringify({ ...module.exports, imported: (${FROM})(m) })));
`,
    "app/a.test.ts": `import { expect, test } from "bun:test";
import esm from "outer";
test("t", () => expect(esm.named).toBe("npm 8.0.0"));
`,
    // No undici installed.
    "bare/node_modules/lib/package.json": { name: "lib", version: "1.0.0", type: "module", main: "index.js", dependencies: { undici: "8" } },
    "bare/node_modules/lib/index.js": `import * as u from "undici";\nexport const from = (${FROM})(u);\n`,
    "bare/main.ts": `import { from } from "lib";\nimport * as u from "undici";\nconsole.log(JSON.stringify([from, (${FROM})(u)]));\n`,
    // `npm:` specifiers and import maps.
    ...undici("mapped/node_modules/undici", "7.0.0"),
    "mapped/deno.json": { imports: { undici: "npm:undici@7", client: "npm:undici@7" } },
    "mapped/main.ts": `import * as a from "undici";\nimport * as b from "client";\nimport * as c from "npm:undici@7";\n` +
      `const from: (m: any) => string = ${FROM};\nconsole.log(JSON.stringify([from(a), from(b), from(c)]));\n`,
    // An isolated install: packages are links into a store.
    ...undici("isolated/node_modules/.bun/undici@8.1.0/node_modules/undici", "8.1.0"),
    "isolated/node_modules/.bun/esm@1.0.0/node_modules/esm/package.json": { name: "esm", version: "1.0.0", type: "module", main: "index.js", dependencies: { undici: "8" } },
    "isolated/node_modules/.bun/esm@1.0.0/node_modules/esm/index.js": `import { Agent } from "undici";\nexport const from = Agent.from ?? "bun";\n`,
    "isolated/main.ts": `import { from } from "esm";\nconsole.log(JSON.stringify(from));\n`,
  });
  const store = join(root, "isolated/node_modules/.bun");
  symlinkSync(join(store, "undici@8.1.0/node_modules/undici"), join(store, "esm@1.0.0/node_modules/undici"), "junction");
  symlinkSync(join(store, "esm@1.0.0/node_modules/esm"), join(root, "isolated/node_modules/esm"), "junction");
});

const expected = {
  local: "npm 8.0.0",
  dynamic: "npm 8.0.0",
  computed: "npm 8.0.0",
  esm: { named: "npm 8.0.0", star: "npm 8.0.0", dynamic: "npm 8.0.0" },
  untouched: 'import "undici"',
  cjs: "npm 5.0.0",
  dotcjs: "npm 8.0.0",
};

async function output(dir: string, entry: string, args = ["--preload", preload]): Promise<unknown> {
  const r = await run(["--no-install", ...args, entry], join(root, dir));
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout);
}

describe("at runtime", () => {
  // When this fails, Bun loads the package itself and undici.ts can go.
  test("without the preload it is Bun's module everywhere", async () => {
    expect(await output("app", "main.ts", [])).toEqual({
      local: "bun", dynamic: "bun", computed: "bun",
      esm: { named: "bun", star: "bun", dynamic: "bun" },
      untouched: 'import "undici"', cjs: "bun", dotcjs: "bun",
    });
  });

  test("local modules and packages get the version installed for each", async () => {
    expect(await output("app", "main.ts")).toEqual(expected);
  });

  test("a local CommonJS module", async () => {
    expect(await output("app", "local.js")).toEqual({ required: "npm 8.0.0", imported: "npm 8.0.0" });
  });

  test("npm: specifiers and import maps", async () => {
    expect(await output("mapped", "main.ts")).toEqual(["npm 7.0.0", "npm 7.0.0", "npm 7.0.0"]);
  });

  test("an isolated install", async () => {
    expect(await output("isolated", "main.ts")).toBe("npm 8.1.0");
  });

  test("Bun's module stays where the package is not installed", async () => {
    expect(await output("bare", "main.ts")).toEqual(["bun", "bun"]);
  });

  test("under bun test --isolate", async () => {
    const r = await run(["test", "--isolate", "--no-install", "--preload", preload, "./a.test.ts"], join(root, "app"));
    expect(r.stderr).toContain("1 pass");
    expect(r.code).toBe(0);
  });
});

test("mock.module(\"undici\") mocks the installed packages too", async () => {
  write({
    "app/b.test.ts": `import { expect, mock, test, vi } from "bun:test";
test("t", async () => {
  mock.module("undici", () => ({ Agent: { from: "mocked" } }));
  const { default: esm } = await import("outer");
  expect(esm).toEqual({ named: "mocked", star: "mocked", dynamic: "mocked" });
  expect([(await import("undici")).Agent.from, require("undici").Agent.from, (await import("cjs")).default.from]).toEqual(["mocked", "mocked", "mocked"]);
  vi.mock("undici", () => ({ Agent: { from: "again" } }));
  expect((await import("undici")).Agent.from).toBe("again");
});
`,
  });
  for (const isolate of [[], ["--isolate"]]) {
    const r = await run(["test", ...isolate, "--no-install", "--preload", preload, "./b.test.ts"], join(root, "app"));
    expect(r.stderr).toContain("1 pass");
    expect(r.code).toBe(0);
  }
});

test("mock.module() of anything else is resolved from the test, as without the preload", async () => {
  write({
    "mocks/dep.ts": `export const v = "real";\n`,
    "mocks/use.ts": `export { v } from "./dep.ts";\n`,
    "mocks/a.test.ts": `import { expect, jest, mock, test, vi } from "bun:test";
test("t", async () => {
  mock.module("./dep.ts", () => ({ v: "mock" }));
  expect((await import("./use.ts")).v).toBe("mock");
  jest.mock("./dep.ts", () => ({ v: "jest" }));
  expect((await import("./dep.ts")).v).toBe("jest");
  vi.mock("./dep.ts", () => ({ v: "vi" }));
  expect((await import("./dep.ts")).v).toBe("vi");
});
`,
  });
  for (const args of [[], ["--isolate"], ["--coverage"]]) {
    const r = await run(["test", ...args, "--no-install", "--preload", preload, "./a.test.ts"], join(root, "mocks"));
    expect(r.stderr).toContain("1 pass");
    expect(r.code).toBe(0);
  }
});

describe("Bun.build", () => {
  async function build(dir: string, config: Partial<Bun.BuildConfig>): Promise<string> {
    const result = await Bun.build({
      entrypoints: [join(root, dir, "main.ts")],
      target: "bun",
      plugins: [createDenoImportsPlugin()],
      ...config,
    });
    expect(result.logs.map(String)).toEqual([]);
    return await result.outputs[0]!.text();
  }

  /** Runs `code` away from the packages, so only what is bundled is found. */
  async function runBundle(code: string): Promise<unknown> {
    mkdirSync(join(root, "out"), { recursive: true });
    const file = join(root, "out", `${Bun.hash(code)}.js`);
    writeFileSync(file, code);
    return await output("out", file, []);
  }

  for (const target of ["bun", "node"] as const) {
    test(`bundles the version installed for each module (${target})`, async () => {
      // (A computed import() cannot be bundled.)
      expect(await runBundle(await build("app", { target }))).toEqual({ ...expected, computed: "bun" });
    });
  }

  test("npm: specifiers and import maps", async () => {
    expect(await runBundle(await build("mapped", {}))).toEqual(["npm 7.0.0", "npm 7.0.0", "npm 7.0.0"]);
  });

  test("an external undici stays as written", async () => {
    for (const config of [{ external: ["undici"] }, { plugins: [createDenoImportsPlugin({ external: ["undici"] })] }]) {
      const code = await build("app", config);
      expect(code).toMatch(/from "undici"/);
      expect(code).not.toContain("npm 8.0.0");
    }
    expect(await build("app", { packages: "external" })).toMatch(/from "undici"/);
  });

  test("Bun's module stays where the package is not installed", async () => {
    expect(await runBundle(await build("bare", {}))).toEqual(["bun", "bun"]);
  });
});

test("redirectUndici changes imports and require() calls of the package only", () => {
  const redirect = (source: string) => redirectUndici(source, "ts", () => "/u.js");
  expect(redirect(`import { fetch } from "undici"; fetch();`)).toBe(`import { fetch } from "/u.js"; fetch();`);
  expect(redirect("const u = require(`undici`), v = require('undici');")).toBe(`const u = require("/u.js"), v = require("/u.js");`);
  for (
    const source of [
      `import types from "undici/types"; types;`,
      `import type { Agent } from "undici";`,
      `const s = 'require("undici")'; // require("undici")`,
      `loader.require("undici");`,
      `require("undici" + suffix);`,
    ]
  ) expect(redirect(source)).toBeUndefined();
});
