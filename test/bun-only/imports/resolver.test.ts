// createDenoResolver against the fixtures in fixtures/imports/: workspace
// exports, imports/scopes precedence, aliased npm targets, @jsr packages,
// the alias map, externals, and the remote-module hook.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createDenoResolver,
  DenoResolveError,
  type PackageInstaller,
  type RemoteModuleHandler,
} from "../../../src/imports/resolver.ts";
import { aliasName, canonicalKey, parsePackageSpecifier } from "../../../src/imports/specifiers.ts";
import { repo, run } from "./_fixtures.ts";
import { startRegistry } from "./_registry.ts";

const fixtures = resolve(import.meta.dir, "../fixtures/imports");
const project = join(fixtures, "project");
const versions = join(fixtures, "versions");
const cache = join(versions, "cache");
const nm = join(project, "node_modules");
const temps: string[] = [];

afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function temp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "buno-imports-")));
  temps.push(d);
  return d;
}

describe("config discovery", () => {
  test("walks up to deno.jsonc and loads the workspace members", () => {
    const r = createDenoResolver({ root: join(project, "src/scoped/deeper") });
    expect(r.workspace?.root.path).toBe(join(project, "deno.jsonc"));
    expect(r.workspace?.members.map((m) => m.name)).toEqual(["@fixture/lib", "@fixture/scoring"]);
  });

  test("starting inside a member finds the enclosing workspace root", () => {
    const r = createDenoResolver({ root: join(project, "packages/lib") });
    expect(r.workspace?.root.path).toBe(join(project, "deno.jsonc"));
  });

  test("an explicit config path, or config: false", () => {
    const explicit = createDenoResolver({ root: fixtures, config: "project/packages/lib/deno.json" });
    expect(explicit.workspace?.root.name).toBe("@fixture/lib");
    expect(createDenoResolver({ root: project, config: false }).workspace).toBeUndefined();
  });

  test("workspace globs list member directories", () => {
    const dir = temp();
    writeFileSync(join(dir, "deno.json"), JSON.stringify({ workspace: ["./pkgs/*"] }));
    for (const n of ["b", "a"]) {
      mkdirSync(join(dir, "pkgs", n), { recursive: true });
      writeFileSync(join(dir, "pkgs", n, "deno.json"), JSON.stringify({ name: `@g/${n}`, exports: "./mod.ts" }));
    }
    const r = createDenoResolver({ root: dir });
    expect(r.workspace?.members.map((m) => m.name)).toEqual(["@g/a", "@g/b"]);
    expect(r.resolve("@g/b", join(dir, "main.ts"))?.path).toBe(join(dir, "pkgs/b/mod.ts"));
  });

  test("importMap names a separate import map file", () => {
    const dir = temp();
    mkdirSync(join(dir, "maps"));
    writeFileSync(join(dir, "deno.json"), JSON.stringify({ importMap: "./maps/import_map.json" }));
    writeFileSync(join(dir, "maps/import_map.json"), JSON.stringify({ imports: { x: "./x.ts" } }));
    expect(createDenoResolver({ root: dir }).resolve("x", join(dir, "main.ts"))?.path).toBe(join(dir, "maps/x.ts"));
  });

  test("URL and npm: keys are remapped too (vendored remote modules)", () => {
    const dir = temp();
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({ imports: { "https://deno.land/std/": "./vendor/std/", "npm:old@1": "./shim.ts" } }),
    );
    const r = createDenoResolver({ root: dir, allowRemote: false });
    expect(r.resolve("https://deno.land/std/path/mod.ts", join(dir, "main.ts"))?.path).toBe(
      join(dir, "vendor/std/path/mod.ts"),
    );
    expect(r.resolve("npm:old@1", join(dir, "main.ts"))?.path).toBe(join(dir, "shim.ts"));
    // An unmapped URL needs remote support, turned off here.
    expect(() => r.resolve("https://deno.land/x/other.ts", join(dir, "main.ts"))).toThrow(
      "remote imports are turned off",
    );
  });
});

describe("workspace members", () => {
  const r = createDenoResolver({ root: project });
  const main = join(project, "src/main.ts");

  test("string exports resolve the member root", () => {
    expect(r.resolve("@fixture/lib", main)).toEqual({ path: join(project, "packages/lib/mod.ts"), external: false });
  });

  test("object exports resolve root and subpath exports", () => {
    expect(r.resolve("@fixture/scoring", main)?.path).toBe(join(project, "packages/scoring/mod.ts"));
    expect(r.resolve("@fixture/scoring/source", main)?.path).toBe(join(project, "packages/scoring/source/imports.ts"));
  });

  test("a jsr: specifier naming a member resolves to the member", () => {
    expect(r.resolve("jsr:@fixture/scoring@^0.1/source", main)?.path).toBe(
      join(project, "packages/scoring/source/imports.ts"),
    );
  });

  test("a missing export is an error", () => {
    expect(() => r.resolve("@fixture/scoring/nope", main)).toThrow(DenoResolveError);
    expect(() => r.resolve("@fixture/scoring/nope", main)).toThrow('has no export "./nope"');
  });

  test("a member's own imports apply inside the member only", () => {
    expect(r.resolve("greet", join(project, "packages/lib/mod.ts"))?.path).toBe(
      join(project, "packages/lib/member_greet.ts"),
    );
    expect(r.resolve("greet", join(project, "packages/scoring/source/imports.ts"))?.path).toBe(
      join(project, "src/greet/root.ts"),
    );
    expect(r.resolve("greet", main)?.path).toBe(join(project, "src/greet/root.ts"));
  });
});

describe("imports and scopes", () => {
  const r = createDenoResolver({ root: project });
  const main = join(project, "src/main.ts");

  test("exact keys beat prefixes; the longest prefix wins", () => {
    expect(r.resolve("#util/plain.ts", main)?.path).toBe(join(project, "src/util/plain.ts"));
    expect(r.resolve("#util/special.ts", main)?.path).toBe(join(project, "src/util/override.ts"));
    expect(r.resolve("mixed/deep/thing.ts", main)?.path).toBe(join(project, "src/mixed_deep/thing.ts"));
    expect(r.resolve("mixed/other.ts", main)?.path).toBe(join(project, "src/mixed/other.ts"));
  });

  test("the most specific matching scope wins over top-level imports", () => {
    expect(r.resolve("greet", join(project, "src/scoped/a.ts"))?.path).toBe(join(project, "src/greet/scoped.ts"));
    expect(r.resolve("greet", join(project, "src/scoped/deeper/b.ts"))?.path).toBe(
      join(project, "src/greet/deeper.ts"),
    );
    expect(r.resolve("greet", join(project, "src/scopedish.ts"))?.path).toBe(join(project, "src/greet/root.ts"));
  });

  test("a scope falls through to top-level imports for keys it lacks", () => {
    expect(r.resolve("cel-js", join(project, "src/scoped/deeper/b.ts"))?.path).toBe(
      join(nm, "@marcbachmann/cel-js/index.js"),
    );
  });

  test("an aliased npm target and a subpath target", () => {
    expect(r.resolve("cel-js", main)?.path).toBe(join(nm, "@marcbachmann/cel-js/index.js"));
    expect(r.resolve("react", main)?.path).toBe(join(nm, "react/index.js"));
    expect(r.resolve("react/jsx-runtime", main)?.path).toBe(join(nm, "react/jsx-runtime.js"));
  });

  test("jsr targets resolve the @jsr package closest to the importer, with subpaths", () => {
    // The repo's own node_modules has a real @std/path further up; the
    // fixture's @jsr/std__path is closer and wins.
    expect(r.resolve("@std/path", main)?.path).toBe(join(nm, "@jsr/std__path/mod.js"));
    expect(r.resolve("@std/path/posix", main)?.path).toBe(join(nm, "@jsr/std__path/posix/mod.js"));
  });

  test("a builtin target stays external; a bare target can name a member", () => {
    expect(r.resolve("fs-alias", main)).toEqual({ path: "node:fs", external: true });
    expect(r.resolve("lib-alias", main)?.path).toBe(join(project, "packages/lib/mod.ts"));
  });

  test("an entry point (no importer) resolves from the root", () => {
    expect(r.resolve("greet")?.path).toBe(join(project, "src/greet/root.ts"));
  });

  const offline = createDenoResolver({ root: project, allowRemote: false });

  test("a mapped remote target with remote imports turned off is an error", () => {
    expect(() => offline.resolve("url-in-string", main)).toThrow("remote imports are turned off");
  });

  test("an http(s) specifier with remote imports turned off is an error naming the settings", () => {
    expect(() => offline.resolve("https://example.com/x.ts", main)).toThrow(
      /"https:\/\/example\.com\/x\.ts": remote imports are turned off \(allowRemote: false; .*BUNO_ALLOW_REMOTE=0\)/,
    );
  });

  test("leaves native specifiers, unknown bare names and node_modules importers to Bun", () => {
    for (
      const s of [
        "./scoped/a.ts",
        "../x.ts",
        "/abs/x.ts",
        "node:fs",
        "bun:test",
        "file:///x.ts",
        "data:text/javascript,1",
      ]
    ) {
      expect(r.resolve(s, main)).toBeUndefined();
    }
    expect(r.resolve("not-mapped", main)).toBeUndefined();
    expect(r.resolve("greet", join(nm, "react/index.js"))).toBeUndefined();
  });
});

describe("inline npm: and jsr:", () => {
  test("the alias map isolates versions (manifest from cacheDir)", () => {
    const r = createDenoResolver({ root: versions, config: false, cacheDir: cache });
    const from = join(versions, "ext_a/mod.ts");
    const n = join(cache, "node_modules");
    expect(r.resolve("npm:isodep@1", from)?.path).toBe(join(n, "__buno_npm_isodep_1/index.js"));
    expect(r.resolve("npm:isodep@2", from)?.path).toBe(join(n, "__buno_npm_isodep_2/index.js"));
    expect(r.resolve("npm:/isodep@2/extra", from)?.path).toBe(join(n, "__buno_npm_isodep_2/extra.js"));
    expect(r.resolve("jsr:@fix/dual@1.0.0/sub", from)?.path).toBe(join(n, "__buno_jsr_fix__dual_1_0_0/sub.js"));
    expect(r.resolve("jsr:/@fix/dual@2.0.0", from)?.path).toBe(join(n, "__buno_jsr_fix__dual_2_0_0/mod.js"));
  });

  test("an explicit alias map wins over the manifest", () => {
    const r = createDenoResolver({
      root: versions,
      config: false,
      cacheDir: cache,
      aliases: { "npm:isodep@1": "__buno_npm_isodep_2" },
    });
    expect(r.resolve("npm:isodep@1", join(versions, "main.ts"))?.path).toBe(
      join(cache, "node_modules/__buno_npm_isodep_2/index.js"),
    );
  });

  test("the manifest is re-read when it changes", () => {
    const dir = temp();
    mkdirSync(join(dir, "node_modules/__x_one"), { recursive: true });
    writeFileSync(join(dir, "node_modules/__x_one/package.json"), JSON.stringify({ name: "x", main: "i.js" }));
    writeFileSync(join(dir, "node_modules/__x_one/i.js"), "");
    const r = createDenoResolver({ root: dir, config: false, cacheDir: dir });
    expect(() => r.resolve("npm:x@1", join(dir, "m.ts"))).toThrow(DenoResolveError);
    writeFileSync(join(dir, "buno-aliases.json"), JSON.stringify({ aliases: { "npm:x@1": "__x_one" } }));
    utimesSync(join(dir, "buno-aliases.json"), new Date(), new Date(Date.now() + 5000));
    expect(r.aliases()).toEqual({ "npm:x@1": "__x_one" });
    expect(r.resolve("npm:x@1", join(dir, "m.ts"))?.path).toBe(join(dir, "node_modules/__x_one/i.js"));
  });

  test("without an alias entry: bare npm package, then @scope/name or @jsr/scope__name", () => {
    const r = createDenoResolver({ root: project, config: false });
    const main = join(project, "src/main.ts");
    expect(r.resolve("npm:fallback-npm@3/sub", main)?.path).toBe(join(nm, "fallback-npm/sub.js"));
    expect(r.resolve("npm:fallback-npm", main)?.path).toBe(join(nm, "fallback-npm/index.js"));
    expect(r.resolve("jsr:@fix/tool@1/extra", main)?.path).toBe(join(nm, "@jsr/fix__tool/extra.js"));
    expect(r.resolve("jsr:@std/path@1/posix", main)?.path).toBe(join(nm, "@jsr/std__path/posix/mod.js"));
  });

  test("falls back to the config dir and root when the importer is elsewhere", () => {
    const r = createDenoResolver({ root: project });
    const outside = join(temp(), "ext.ts");
    expect(r.resolve("npm:fallback-npm@3", outside)?.path).toBe(join(nm, "fallback-npm/index.js"));
  });

  test("an unresolvable package is an error naming what was tried", () => {
    const r = createDenoResolver({ root: versions, config: false, cacheDir: cache });
    expect(() => r.resolve("npm:isodep@3", join(versions, "main.ts"))).toThrow(/Cannot resolve "npm:isodep@3" \(tried/);
  });
});

describe("externals", () => {
  test("Bun.build's rules (exact, a subpath of an entry, * wildcards), as written", () => {
    const r = createDenoResolver({ root: project, external: ["zod", "npm:zod*", "greet", "@ext/*", "*.css"] });
    const main = join(project, "src/main.ts");
    expect(r.resolve("zod", main)).toEqual({ path: "zod", external: true });
    expect(r.resolve("npm:zod@4", main)).toEqual({ path: "npm:zod@4", external: true });
    expect(r.resolve("npm:zod@4/mini", main)).toEqual({ path: "npm:zod@4/mini", external: true });
    // External wins over the import map.
    expect(r.resolve("greet", main)).toEqual({ path: "greet", external: true });
    // As Bun.build({ external: ["zod"] }) does, "zod" covers its subpaths.
    expect(r.resolve("zod/v4", main)).toEqual({ path: "zod/v4", external: true });
    expect(r.isExternal("zodiac")).toBe(false);
    expect(r.isExternal("greeting")).toBe(false);
    expect(r.isExternal("@ext/a/b")).toBe(true);
    expect(r.isExternal("./x.css")).toBe(true);
    expect(r.isExternal("./x.ts")).toBe(false);
  });
});

describe("Deno's import-map precedence", () => {
  test("implicit npm:/jsr: subpaths compete on length with explicit prefixes, and expand subpath targets", () => {
    const dir = temp();
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({
        imports: {
          "@std/": "./vendor/std/",
          "@std/path": "jsr:@std/path@1",
          foo: "npm:foo@1/sub",
          bar: "npm:bar@1",
          "bar/": "./bar-local/",
        },
      }),
    );
    const r = createDenoResolver({ root: dir });
    const main = join(dir, "main.ts");
    // Deno 2.9: import.meta.resolve("@std/path/posix") is jsr:/@std/path@1/posix, not ./vendor/std/path/posix.
    expect(r.packageFor("@std/path/posix", main)).toEqual({
      kind: "jsr",
      name: "@std/path",
      version: "1",
      subpath: "/posix",
    });
    expect(r.resolve("@std/fs/mod.ts", main)?.path).toBe(join(dir, "vendor/std/fs/mod.ts"));
    // Deno: "foo/x" → npm:foo@1/sub/x.
    expect(r.packageFor("foo/x", main)).toEqual({ kind: "npm", name: "foo", version: "1", subpath: "/sub/x" });
    // An explicit "bar/" key beats the implicit one.
    expect(r.packageFor("bar/x.ts", main)).toBeUndefined();
    expect(r.resolve("bar/x.ts", main)?.path).toBe(join(dir, "bar-local/x.ts"));
  });

  test("importMapTarget returns the mapped target without resolving it", () => {
    const dir = temp();
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({
        imports: { z: "npm:zod@4", zod: "./shim.ts" },
        scopes: { "./scoped/": { z: "npm:zod@3" } },
      }),
    );
    const r = createDenoResolver({ root: dir, external: ["z"] });
    const main = join(dir, "main.ts");
    expect(r.importMapTarget("z", main)).toBeUndefined(); // an external entry is settled first
    const plain = createDenoResolver({ root: dir });
    expect(plain.importMapTarget("z", main)).toBe("npm:zod@4");
    expect(plain.importMapTarget("z/v4/core", main)).toBe("npm:zod@4/v4/core");
    expect(plain.importMapTarget("zod", main)).toBe("./shim.ts");
    expect(plain.importMapTarget("z", join(dir, "scoped/mod.ts"))).toBe("npm:zod@3");
    expect(plain.importMapTarget("unmapped", main)).toBeUndefined();
    expect(plain.importMapTarget("./z", main)).toBeUndefined();
    expect(plain.importMapTarget("z", join(dir, "node_modules/pkg/index.js"))).toBeUndefined();
    // Entry points (no importer) see the root imports.
    expect(plain.importMapTarget("z")).toBe("npm:zod@4");
  });

  test("an import-map entry beats a workspace member of the same name", () => {
    const dir = temp();
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({ workspace: ["./lib"], imports: { "@my/lib": "./other.ts" } }),
    );
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib/deno.json"), JSON.stringify({ name: "@my/lib", exports: "./mod.ts" }));
    const r = createDenoResolver({ root: dir });
    // Deno 2.9: import.meta.resolve("@my/lib") is .../other.ts.
    expect(r.resolve("@my/lib", join(dir, "main.ts"))?.path).toBe(join(dir, "other.ts"));
    expect(r.resolve("jsr:@my/lib", join(dir, "main.ts"))?.path).toBe(join(dir, "lib/mod.ts"));
  });
});

describe("package lookups stay inside node_modules", () => {
  function pkg(root: string, dir: string, manifest: Record<string, unknown>): void {
    mkdirSync(join(root, "node_modules", dir), { recursive: true });
    writeFileSync(join(root, "node_modules", dir, "package.json"), JSON.stringify({ main: "i.js", ...manifest }));
    writeFileSync(join(root, "node_modules", dir, "i.js"), "");
  }

  test("a jsr: name never resolves to an unrelated npm package of the same name", () => {
    const dir = temp();
    pkg(dir, "@zod/mini", { name: "@zod/mini", version: "4.6.7" });
    const r = createDenoResolver({ root: dir, config: false });
    expect(() => r.resolve("jsr:@zod/mini@4", join(dir, "m.ts"))).toThrow(DenoResolveError);
    // The same, with the JSR package installed next to it.
    const both = temp();
    pkg(both, "@zod/mini", { name: "@zod/mini", version: "4.6.7" });
    pkg(both, "@jsr/zod__mini", { name: "@jsr/zod__mini", version: "4.0.0" });
    expect(createDenoResolver({ root: both, config: false }).resolve("jsr:@zod/mini@4", join(both, "m.ts"))?.path)
      .toBe(join(both, "node_modules/@jsr/zod__mini/i.js"));
    // A key-named install of a JSR package (buno sync's "@std/path": "npm:@jsr/std__path@1") still counts.
    const synced = temp();
    pkg(synced, "@fix/keyed", { name: "@jsr/fix__keyed", version: "1.0.0" });
    expect(createDenoResolver({ root: synced, config: false }).resolve("jsr:@fix/keyed@1", join(synced, "m.ts"))?.path)
      .toBe(join(synced, "node_modules/@fix/keyed/i.js"));
  });

  test("an alias shares the copy installed under the package's own name at the same version", () => {
    const dir = temp();
    pkg(dir, "__buno_npm_core_1_0_0", { name: "core", version: "1.0.0" });
    pkg(dir, "core", { name: "core", version: "1.0.0" });
    const r = createDenoResolver({
      root: dir,
      config: false,
      cacheDir: dir,
      aliases: { "npm:core@1.0.0": "__buno_npm_core_1_0_0" },
    });
    expect(r.resolve("npm:core@1.0.0", join(dir, "m.ts"))?.path).toBe(join(dir, "node_modules/core/i.js"));
    // Another version under the name: the alias keeps its own copy.
    pkg(dir, "core", { name: "core", version: "1.1.0" });
    expect(r.resolve("npm:core@1.0.0", join(dir, "m.ts"))?.path).toBe(
      join(dir, "node_modules/__buno_npm_core_1_0_0/i.js"),
    );
  });

  test("never triggers Bun's auto-install outside a node_modules tree", async () => {
    const registry = startRegistry([
      { name: "buno-autoinst", version: "7.0.0", files: { "index.js": "export default 7;\n" } },
    ]);
    try {
      const dir = temp();
      const script = join(dir, "probe.ts");
      writeFileSync(
        script,
        `import { createDenoResolver } from ${JSON.stringify(join(repo, "src/imports/resolver.ts"))};
const r = createDenoResolver({ root: ${JSON.stringify(dir)}, config: false, cacheDir: ${
          JSON.stringify(join(dir, "c"))
        } });
try { console.log("resolved", r.resolve("npm:buno-autoinst@6.0.0", ${JSON.stringify(join(dir, "m.ts"))})?.path); }
catch (e) { console.log("threw", e.name); }
`,
      );
      const env = { BUN_INSTALL_CACHE_DIR: join(dir, "bun-cache"), NPM_CONFIG_REGISTRY: registry.url };
      const r = await run([script], dir, env);
      expect(r.stdout).toContain("threw DenoResolveError");
      expect(registry.requests).toEqual([]);
      // Control: a plain Bun.resolveSync from the same directory does auto-install (from the fake registry).
      const control = await run(
        ["-e", `console.log(Bun.resolveSync("buno-autoinst", ${JSON.stringify(dir)}))`],
        dir,
        env,
      );
      expect(control.stdout).toContain("buno-autoinst@7.0.0");
      expect(registry.requests.length).toBeGreaterThan(0);
    } finally {
      registry.stop();
    }
  });
});

describe("remote module hook", () => {
  const remoteFile = join(versions, "ext_a/mod.ts");

  function handler(answer: (url: string) => string | undefined, async = false): {
    calls: string[];
    remote: RemoteModuleHandler;
  } {
    const calls: string[] = [];
    return {
      calls,
      remote: {
        resolveUrl(url) {
          calls.push(url);
          return async ? Promise.resolve(answer(url)) : answer(url);
        },
        urlForPath: (path) => (path === remoteFile ? "https://example.com/lib/mod.ts" : undefined),
      },
    };
  }

  test("http(s) specifiers, relative imports of cached modules, and mapped URLs go to the handler", () => {
    const { calls, remote } = handler((url) => `/cache${new URL(url).pathname}`);
    const r = createDenoResolver({ root: project, remote });
    expect(r.resolve("https://example.com/x.ts", join(project, "src/main.ts"))).toEqual({
      path: "/cache/x.ts",
      external: false,
    });
    expect(r.resolve("./dep.ts", remoteFile)?.path).toBe("/cache/lib/dep.ts");
    expect(r.resolve("/root.ts", remoteFile)?.path).toBe("/cache/root.ts");
    expect(r.resolve("./local.ts", join(project, "src/main.ts"))).toBeUndefined();
    expect(r.resolve("url-in-string", join(project, "src/main.ts"))?.path).toBe("/cache/not-a-module.ts");
    // Bare specifiers in a remote module go through the import map only.
    expect(r.resolve("greet", remoteFile)?.path).toBe(join(project, "src/greet/root.ts"));
    expect(r.resolve("node:fs", remoteFile)).toBeUndefined();
    expect(r.resolve("fs", remoteFile)).toBeUndefined();
    expect(() => r.resolve("not-mapped", remoteFile)).toThrow("needs an import map entry");
    expect(calls).toEqual([
      "https://example.com/x.ts",
      "https://example.com/lib/dep.ts",
      "https://example.com/root.ts",
      "https://example.com/not-a-module.ts?x=//y",
    ]);
  });

  test("a remote module may not import file: modules or (from https) http modules, as in Deno", () => {
    const { calls, remote } = handler((url) => `/cache${new URL(url).pathname}`);
    const r = createDenoResolver({ root: project, remote });
    expect(() => r.resolve("file:///etc/passwd", remoteFile)).toThrow(
      /imported from https:\/\/example\.com\/lib\/mod\.ts: remote modules are not allowed to import local modules/,
    );
    expect(() => r.resolve("http://example.com/plain.ts", remoteFile)).toThrow(
      /modules imported via https are not allowed to import http modules/,
    );
    expect(() => r.resolve("http://example.com/plain.ts", remoteFile)).toThrow(DenoResolveError);
    // A local module may do both.
    expect(r.resolve("file:///etc/passwd", join(project, "src/main.ts"))).toBeUndefined();
    expect(r.resolve("http://example.com/plain.ts", join(project, "src/main.ts"))?.path).toBe("/cache/plain.ts");
    expect(calls).toEqual(["http://example.com/plain.ts"]);
  });

  test("relative imports in a remote module still go through import-map URL keys; packageFor sees mapped packages", () => {
    const dir = temp();
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({
        imports: {
          "https://example.com/lib/dep.ts": "./override.ts",
          "https://example.com/lib/pkg.ts": "npm:some-pkg@2/sub",
          zz: "npm:zz@4",
        },
      }),
    );
    const { calls, remote } = handler((url) => `/cache${new URL(url).pathname}`);
    const r = createDenoResolver({ root: dir, remote });
    // Deno: an import map entry for the URL overrides the remote module's relative import.
    expect(r.resolve("./dep.ts", remoteFile)?.path).toBe(join(dir, "override.ts"));
    expect(r.resolve("./other.ts", remoteFile)?.path).toBe("/cache/lib/other.ts");
    expect(calls).toEqual(["https://example.com/lib/other.ts"]);
    expect(r.packageFor("./pkg.ts", remoteFile)).toEqual({
      kind: "npm",
      name: "some-pkg",
      version: "2",
      subpath: "/sub",
    });
    expect(r.packageFor("zz/v4", remoteFile)).toEqual({ kind: "npm", name: "zz", version: "4", subpath: "/v4" });
    expect(r.packageFor("npm:inline@1", remoteFile)).toEqual({
      kind: "npm",
      name: "inline",
      version: "1",
      subpath: "",
    });
    expect(r.packageFor("./dep.ts", remoteFile)).toBeUndefined();
    expect(r.packageFor("node:fs", remoteFile)).toBeUndefined();
  });

  test("an async handler needs resolveAsync (resolveMaybeAsync returns the promise)", async () => {
    const { remote } = handler(() => "/cache/file.ts", true);
    const r = createDenoResolver({ root: project, remote });
    expect(() => r.resolve("https://example.com/x.ts")).toThrow("resolveAsync");
    expect(await r.resolveAsync("https://example.com/x.ts")).toEqual({ path: "/cache/file.ts", external: false });
    expect(r.resolveMaybeAsync("https://example.com/x.ts")).toBeInstanceOf(Promise);
    expect(r.resolveMaybeAsync("greet")).toEqual({ path: join(project, "src/greet/root.ts"), external: false });
  });
});

describe("installMissing", () => {
  /**
   * An installer that writes `<dir>/node_modules/<alias>` for each package
   * (its `index.js` exports the canonical key) and merges the alias map, as
   * installPackages does; `fail` names packages whose install throws.
   */
  function fakeInstaller(fail: (key: string) => boolean = () => false) {
    const calls: string[][] = [];
    const installer: PackageInstaller = async (packages, dir) => {
      const keys = packages.map(canonicalKey);
      calls.push(keys);
      const bad = keys.find(fail);
      if (bad) throw new Error(`no such package ${bad}`);
      const file = join(dir, "buno-aliases.json");
      let aliases: Record<string, string> = {};
      try {
        aliases = JSON.parse(readFileSync(file, "utf8")).aliases;
      } catch {
        // First install.
      }
      for (const p of packages) {
        const alias = aliasName(p);
        const pkgDir = join(dir, "node_modules", alias);
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: alias, version: "1.0.0", main: "index.js" }));
        writeFileSync(join(pkgDir, "index.js"), `export default ${JSON.stringify(canonicalKey(p))};\n`);
        aliases[canonicalKey(p)] = alias;
      }
      writeFileSync(file, JSON.stringify({ aliases }));
      return aliases;
    };
    return { calls, installer };
  }

  const aliasFile = (dir: string, spec: string) =>
    join(dir, "node_modules", aliasName(parsePackageSpecifier(spec)!), "index.js");

  test("installs a missing package into cacheDir and resolves it", async () => {
    const dir = temp();
    const cacheDir = join(dir, "cache");
    const { calls, installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, cacheDir, installMissing: true, installer });
    expect((await r.resolveAsync("npm:pkg-a@1", join(dir, "main.ts")))?.path).toBe(aliasFile(cacheDir, "npm:pkg-a@1"));
    expect(calls).toEqual([["npm:pkg-a@1"]]);
    // Installed now: no second install.
    expect((await r.resolveAsync("npm:pkg-a@1", join(dir, "main.ts")))?.path).toBe(aliasFile(cacheDir, "npm:pkg-a@1"));
    expect(calls).toHaveLength(1);
  });

  test("packages missing in the same tick are installed together", async () => {
    const dir = temp();
    const { calls, installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, cacheDir: join(dir, "cache"), installMissing: true, installer });
    const importer = join(dir, "main.ts");
    await Promise.all([
      r.resolveMaybeAsync("npm:pkg-a@1", importer),
      r.resolveMaybeAsync("npm:pkg-b@2", importer),
      r.resolveMaybeAsync("npm:pkg-a@1/sub", importer),
    ]).catch(() => {}); // pkg-a has no ./sub file; only the install count matters here.
    expect(calls).toEqual([["npm:pkg-a@1", "npm:pkg-b@2"]]);
  });

  test("resolve() never installs; resolveAsync() does", () => {
    const dir = temp();
    const { calls, installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, cacheDir: join(dir, "cache"), installMissing: true, installer });
    expect(() => r.resolve("npm:pkg-a@1", join(dir, "main.ts"))).toThrow(/resolveAsync\(\) installs npm:pkg-a@1/);
    expect(calls).toEqual([]);
  });

  test("off by default; with allowRemote cache-only or false the error says so", async () => {
    const dir = temp();
    const { calls, installer } = fakeInstaller();
    const importer = join(dir, "main.ts");
    const plain = createDenoResolver({ root: dir, config: false, cacheDir: join(dir, "cache"), installer });
    await expect(plain.resolveAsync("npm:pkg-a@1", importer)).rejects.toThrow(/^Cannot resolve "npm:pkg-a@1" \(tried [^)]*\)$/);
    for (const allowRemote of ["cache-only", false] as const) {
      const r = createDenoResolver({ root: dir, config: false, cacheDir: join(dir, "cache"), allowRemote, installer });
      await expect(r.resolveAsync("npm:pkg-a@1", importer)).rejects.toThrow(
        allowRemote ? /on-demand install is off .*BUNO_ALLOW_REMOTE=cache-only/ : /on-demand install is off .*BUNO_ALLOW_REMOTE=0/,
      );
    }
    expect(calls).toEqual([]);
  });

  test("a failed install is reported, then tried again by the next import; it fails only its own package", async () => {
    const dir = temp();
    const cacheDir = join(dir, "cache");
    let registryDown = true;
    const { calls, installer } = fakeInstaller((k) => registryDown && k === "npm:nope@1");
    const r = createDenoResolver({ root: dir, config: false, cacheDir, installMissing: true, installer });
    const importer = join(dir, "main.ts");
    const [good, bad] = await Promise.allSettled([
      r.resolveAsync("npm:pkg-a@1", importer),
      r.resolveAsync("npm:nope@1", importer),
    ]);
    expect(good).toEqual({ status: "fulfilled", value: { path: aliasFile(cacheDir, "npm:pkg-a@1"), external: false } });
    expect((bad as PromiseRejectedResult).reason).toBeInstanceOf(DenoResolveError);
    expect(String((bad as PromiseRejectedResult).reason.message)).toBe(
      `Cannot resolve "npm:nope@1": installing npm:nope@1 into ${cacheDir} failed: no such package npm:nope@1`,
    );
    // The batch, then each package alone.
    expect(calls).toEqual([["npm:pkg-a@1", "npm:nope@1"], ["npm:pkg-a@1"], ["npm:nope@1"]]);
    // The failure is not remembered: the next import installs again.
    await expect(r.resolveAsync("npm:nope@1", importer)).rejects.toThrow(/installing npm:nope@1 .* failed/);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual(["npm:nope@1"]);
    // Once the install works, the import resolves, and later ones need no install.
    registryDown = false;
    expect((await r.resolveAsync("npm:nope@1", importer))?.path).toBe(aliasFile(cacheDir, "npm:nope@1"));
    expect(calls).toHaveLength(5);
    expect((await r.resolveAsync("npm:nope@1", importer))?.path).toBe(aliasFile(cacheDir, "npm:nope@1"));
    expect(calls).toHaveLength(5);
  });

  test("an install that does not provide the package is an error, not a loop", async () => {
    const dir = temp();
    const calls: string[][] = [];
    const installer: PackageInstaller = async (packages) => {
      calls.push(packages.map(canonicalKey));
      return {};
    };
    const r = createDenoResolver({ root: dir, config: false, cacheDir: join(dir, "cache"), installMissing: true, installer });
    await expect(r.resolveAsync("npm:pkg-a@1", join(dir, "main.ts"))).rejects.toThrow(
      /npm:pkg-a@1 was installed into .*, but it still does not resolve/,
    );
    expect(calls).toHaveLength(1);
  });

  test("without a cacheDir it installs into packageCacheDir, searched after the project's node_modules", async () => {
    const dir = temp();
    const pkgCache = join(dir, "pkg-cache");
    const own = join(dir, "node_modules", "pkg-own");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "package.json"), JSON.stringify({ name: "pkg-own", version: "1.0.0", main: "index.js" }));
    writeFileSync(join(own, "index.js"), "export default 1;\n");
    const { calls, installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, packageCacheDir: "pkg-cache", installMissing: true, installer });
    const importer = join(dir, "main.ts");
    expect((await r.resolveAsync("npm:pkg-own@1", importer))?.path).toBe(join(own, "index.js"));
    expect((await r.resolveAsync("npm:pkg-a@1", importer))?.path).toBe(aliasFile(pkgCache, "npm:pkg-a@1"));
    expect(calls).toEqual([["npm:pkg-a@1"]]);
    // Another resolver (another process) finds it there without installing.
    const again = fakeInstaller();
    const r2 = createDenoResolver({ root: dir, config: false, packageCacheDir: pkgCache, installMissing: true, installer: again.installer });
    expect(r2.resolve("npm:pkg-a@1", importer)?.path).toBe(aliasFile(pkgCache, "npm:pkg-a@1"));
    expect(again.calls).toEqual([]);
  });

  test("a missing subpath of an installed package that exports only subpaths installs nothing", async () => {
    const dir = temp();
    const pkg = join(dir, "node_modules", "only-sub");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "only-sub", version: "1.0.0", exports: { "./a": "./a.js" } }));
    writeFileSync(join(pkg, "a.js"), "export default 1;\n");
    const { calls, installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, packageCacheDir: "pkg-cache", installMissing: true, installer });
    const importer = join(dir, "main.ts");
    expect((await r.resolveAsync("npm:only-sub@1/a", importer))?.path).toBe(join(pkg, "a.js"));
    await expect(r.resolveAsync("npm:only-sub@1/b", importer)).rejects.toThrow(
      /^Cannot resolve "npm:only-sub@1\/b" \(tried [^)]*\)$/,
    );
    expect(calls).toEqual([]);
  });

  test("explicit aliases still see what was installed on demand", async () => {
    const dir = temp();
    const cacheDir = join(dir, "cache");
    const { installer } = fakeInstaller();
    const r = createDenoResolver({ root: dir, config: false, cacheDir, aliases: {}, installMissing: true, installer });
    expect((await r.resolveAsync("npm:pkg-a@1", join(dir, "main.ts")))?.path).toBe(aliasFile(cacheDir, "npm:pkg-a@1"));
  });
});
