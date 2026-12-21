// Runtime mode: `bun --preload ./src/imports.ts <entry>` in a child process.
// Bun only calls runtime onResolve for the entry, so these prove the onLoad
// rewriting; each fixture fails to run without the preload.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { optionsFromEnv, remoteModeFor, runtimeLoadFilter } from "../../../src/imports/mod.ts";
import { cache, project, projectOutput, repo, run, versions, versionsOutput } from "./_fixtures.ts";
import { type FakeRegistry, fixturePackages, startRegistry } from "./_registry.ts";

const preload = join(repo, "src/imports.ts");

describe("bun --preload buno/imports", () => {
  test("the project fixture fails without the preload", async () => {
    const r = await run(["src/main.ts"], project);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/Cannot find (package|module)/);
  });

  test("discovers deno.jsonc from the working directory", async () => {
    const r = await run(["--preload", preload, "src/main.ts"], project);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(projectOutput);
  });

  // Deno 2.9: `deno run` finds the config from the main module's directory,
  // `deno test` from the working directory.
  test("discovers the config from the main module's directory (bun test: the working directory)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-discovery-")));
    try {
      writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { mylib: "./cwd.ts" } }));
      writeFileSync(join(dir, "cwd.ts"), 'export const v = "cwd config";\n');
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub/deno.json"), JSON.stringify({ imports: { mylib: "./lib.ts" } }));
      writeFileSync(join(dir, "sub/lib.ts"), 'export const v = "main module config";\n');
      writeFileSync(join(dir, "sub/main.ts"), 'import { v } from "mylib";\nconsole.log(v);\n');
      writeFileSync(
        join(dir, "sub/a.test.ts"),
        'import { test } from "bun:test";\nimport { v } from "mylib";\ntest("t", () => console.log(v));\n',
      );
      const r = await run(["--no-install", "--preload", preload, "sub/main.ts"], dir);
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe("main module config");
      // The project fixture from a working directory with no config of its own.
      const p = await run(["--no-install", "--preload", preload, join(project, "src/main.ts")], versions);
      expect(p.stderr).toBe("");
      expect(JSON.parse(p.stdout)).toEqual(projectOutput);
      const t = await run(["test", "--no-install", "--preload", preload, "./sub/a.test.ts"], dir);
      expect(t.code).toBe(0);
      expect(t.stdout + t.stderr).toContain("cwd config");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BUNO_DENO_CONFIG names the config from another working directory", async () => {
    const r = await run(["--preload", preload, join(project, "src/main.ts")], versions, {
      BUNO_DENO_CONFIG: join(project, "deno.jsonc"),
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(projectOutput);
  });

  test("two conflicting versions in one process via BUNO_IMPORTS_CACHE_DIR", async () => {
    const without = await run(["main.ts"], versions);
    expect(without.code).not.toBe(0);
    // Bun loads both extensions concurrently; either import may fail first.
    expect(without.stderr).toMatch(/Cannot find (package|module) '(npm|jsr):/);

    const r = await run(["--preload", preload, "main.ts"], versions, {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cache,
    });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(versionsOutput);
  });

  // cache-only: otherwise the plugin would install it (into the fixture cache, from the real registry).
  test("an unresolvable npm: import fails with the resolver's message", async () => {
    const r = await run(["--preload", preload, "missing.ts"], versions, {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cache,
      BUNO_ALLOW_REMOTE: "cache-only",
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('Cannot resolve "npm:isodep@9"');
    expect(r.stderr).toContain("on-demand install is off");
  });

  // buno/imports goes first: the polyfill's `load` event timer imports
  // Bun.main, which can start loading the entry before a later preload has
  // registered the plugin.
  test("works alongside --preload buno/polyfill (imports first)", async () => {
    const r = await run(["--preload", preload, "--preload", join(repo, "src/polyfill.ts"), "main.ts"], versions, {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cache,
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(versionsOutput);
  });

  test("dynamic imports from an -e entry go through the plugin", async () => {
    const r = await run(["--preload", preload, "-e", 'await import("./main.ts")'], versions, {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cache,
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(versionsOutput);
  });
});

describe("packages installed on demand", () => {
  let registry: FakeRegistry;
  const dirs: string[] = [];
  beforeAll(() => {
    registry = startRegistry(fixturePackages());
  });
  afterAll(() => {
    registry.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** A temp project with `files`, an empty cache whose bunfig points `@jsr` at the fake registry, and the env for it. */
  function setup(files: Record<string, string>) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-on-demand-")));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const cacheDir = join(dir, ".cache");
    mkdirSync(cacheDir);
    writeFileSync(join(cacheDir, "bunfig.toml"), `[install.scopes]\n"@jsr" = ${JSON.stringify(registry.url)}\n`);
    const env: Record<string, string | undefined> = {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cacheDir,
      NPM_CONFIG_REGISTRY: registry.url,
      BUN_INSTALL_CACHE_DIR: join(dir, ".bun-cache"),
      BUNO_ALLOW_REMOTE: undefined,
    };
    return { dir, cacheDir, env };
  }

  const computed = {
    "main.ts": 'const v = "2.0.0";\n' +
      "const m = await import(`npm:buno-test-isodep@${v}`);\n" +
      'const major = "1";\n' +
      "const s = await import(`jsr:@fix/dual@${major}/sub`);\n" +
      "console.log(JSON.stringify({ version: m.version, sub: s.sub }));\n",
  };

  test("a computed npm:/jsr: dynamic import installs the package", async () => {
    const { dir, env } = setup(computed);
    const r = await run(["--preload", preload, "main.ts"], dir, env);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ version: "isodep@2", sub: "@fix/dual@1/sub" });
    // Installed once: a second run fetches nothing.
    const before = registry.requests.length;
    const again = await run(["--preload", preload, "main.ts"], dir, env);
    expect(again.stderr).toBe("");
    expect(registry.requests.length).toBe(before);
  });

  test("with BUNO_ALLOW_REMOTE=cache-only it fails, naming the package and why", async () => {
    const { dir, env } = setup(computed);
    const before = registry.requests.length;
    const r = await run(["--preload", preload, "main.ts"], dir, { ...env, BUNO_ALLOW_REMOTE: "cache-only" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('Cannot resolve "npm:buno-test-isodep@2.0.0"');
    expect(r.stderr).toContain("on-demand install is off");
    expect(registry.requests.length).toBe(before);
  });

  test("a module generated at run time may import a package nobody prepared", async () => {
    const { dir, env } = setup({
      "main.ts": 'import { mkdtempSync, writeFileSync } from "node:fs";\n' +
        'import { tmpdir } from "node:os";\n' +
        'import { join } from "node:path";\n' +
        'import { pathToFileURL } from "node:url";\n' +
        'const out = join(mkdtempSync(join(tmpdir(), "buno-gen-")), "gen.ts");\n' +
        'writeFileSync(out, \'import { version } from "npm:buno-test-isodep@1.0.0";\\nexport const v = version;\\n\');\n' +
        "const m = await import(pathToFileURL(out).href);\n" +
        "console.log(JSON.stringify(m.v));\n",
    });
    const r = await run(["--preload", preload, "main.ts"], dir, env);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toBe("isodep@1");
  });

  test("a package that does not exist fails with the install error", async () => {
    const { dir, env } = setup({
      "main.ts": 'const name = "buno-test-nope";\nawait import(`npm:${name}@1`);\n',
    });
    const r = await run(["--preload", preload, "main.ts"], dir, env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/Cannot resolve "npm:buno-test-nope@1": installing npm:buno-test-nope@1 into .* failed/);
  });

  test("computed relative and node: imports still resolve from the importing module", async () => {
    const { dir, env } = setup({
      "main.ts": 'import { out } from "./sub/a.ts";\nconsole.log(JSON.stringify(await out()));\n',
      "sub/a.ts": "export async function out() {\n" +
        '  const rel = "./b" + ".ts";\n' +
        '  const node = "node:" + "path";\n' +
        "  const b = await import(rel);\n" +
        "  const p = await import(node);\n" +
        "  return { b: b.b, sep: p.sep };\n" +
        "}\n",
      "sub/b.ts": 'export const b = "sub/b";\n',
    });
    const r = await run(["--preload", preload, "main.ts"], dir, env);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ b: "sub/b", sep: "/" });
    // A missing relative module keeps Bun's own error, from the importing module.
    rmSync(join(dir, "sub/b.ts"));
    const missing = await run(["--preload", preload, "main.ts"], dir, env);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain(`Cannot find module './b.ts' from '${join(dir, "sub/a.ts")}'`);
  });

  test("without BUNO_IMPORTS_CACHE_DIR, packages go to BUNO_PACKAGE_CACHE_DIR", async () => {
    const { dir, env } = setup(computed);
    const pkgCache = join(dir, ".pkg-cache");
    mkdirSync(pkgCache);
    writeFileSync(join(pkgCache, "bunfig.toml"), `[install.scopes]\n"@jsr" = ${JSON.stringify(registry.url)}\n`);
    const r = await run(["--preload", preload, "main.ts"], dir, {
      ...env,
      BUNO_IMPORTS_CACHE_DIR: undefined,
      BUNO_PACKAGE_CACHE_DIR: pkgCache,
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ version: "isodep@2", sub: "@fix/dual@1/sub" });
    expect(Object.keys(JSON.parse(readFileSync(join(pkgCache, "buno-aliases.json"), "utf8")).aliases).sort()).toEqual([
      "jsr:@fix/dual@1",
      "npm:buno-test-isodep@2.0.0",
    ]);
  });
});

const hasDeno = Bun.which("deno") !== null;

/** A project whose main.ts imports a snapshot file as `@std/testing/snapshot` does, and data files without a `type`. */
function snapshotProject(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "buno-snap-")));
  mkdirSync(join(dir, "__snapshots__"));
  writeFileSync(join(dir, "__snapshots__/a_test.ts.snap"), 'export const snapshot = {};\n\nsnapshot[`t 1`] = `"v"`;\n');
  writeFileSync(
    join(dir, "snap.ts"),
    'import { pathToFileURL } from "node:url";\n' +
      'const m = await import(pathToFileURL(import.meta.dirname + "/__snapshots__/a_test.ts.snap").href);\n' +
      "console.log(JSON.stringify({ keys: Object.keys(m), snapshot: m.snapshot }));\n",
  );
  writeFileSync(join(dir, "data.json"), '{"a":1}\n');
  writeFileSync(join(dir, "note.txt"), "hello\n");
  writeFileSync(
    join(dir, "main.ts"),
    'import "./snap.ts";\n' +
      'import raw from "./__snapshots__/a_test.ts.snap" with { type: "text" };\n' +
      'import data from "./data.json";\n' +
      'import note from "./note.txt";\n' +
      "console.log(JSON.stringify({ raw, data, note }));\n",
  );
  return dir;
}

describe("files of other extensions", () => {
  test("a .snap file is a JavaScript module; Bun's own loaders are unchanged", async () => {
    const dir = snapshotProject();
    try {
      const r = await run(["--no-install", "--preload", preload, "main.ts"], dir, { BUNO_DENO_CONFIG: "none" });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      const [snap, rest] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(snap).toEqual({ keys: ["snapshot"], snapshot: { "t 1": '"v"' } });
      expect(rest).toEqual({
        raw: readFileSync(join(dir, "__snapshots__/a_test.ts.snap"), "utf8"),
        data: { a: 1 },
        note: "hello\n",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasDeno)("a .snap file imports as under deno run", async () => {
    const dir = snapshotProject();
    try {
      const b = await run(["--no-install", "--preload", preload, "snap.ts"], dir, { BUNO_DENO_CONFIG: "none" });
      const d = Bun.spawnSync(["deno", "run", "-A", "--no-config", "snap.ts"], { cwd: dir });
      expect(d.stderr.toString()).toBe("");
      expect(b.stderr).toBe("");
      expect(b.stdout).toBe(d.stdout.toString());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("optionsFromEnv", () => {
  test("maps the BUNO_* variables", () => {
    expect(optionsFromEnv({})).toEqual({});
    expect(
      optionsFromEnv({
        BUNO_DENO_CONFIG: "none",
        BUNO_IMPORTS_CACHE_DIR: "/c",
        BUNO_REMOTE_CACHE_DIR: "/r",
        BUNO_ALLOW_REMOTE: "TRUE",
      }),
    ).toEqual({ config: false, cacheDir: "/c", remoteCacheDir: "/r", allowRemote: true });
    expect(optionsFromEnv({ BUNO_DENO_CONFIG: "./deno.json", BUNO_ALLOW_REMOTE: "cache-only" })).toEqual({
      config: "./deno.json",
      allowRemote: "cache-only",
    });
    // "0" / "false" / "no" / "off" turn remote modules off, even with a cache directory.
    for (const off of ["0", "false", "No", "off"]) {
      expect(optionsFromEnv({ BUNO_ALLOW_REMOTE: off, BUNO_REMOTE_CACHE_DIR: "/r" })).toEqual({
        remoteCacheDir: "/r",
        allowRemote: false,
      });
    }
    expect(remoteModeFor(optionsFromEnv({ BUNO_ALLOW_REMOTE: "false", BUNO_REMOTE_CACHE_DIR: "/r" }))).toBe(
      undefined,
    );
    expect(optionsFromEnv({ BUNO_ALLOW_REMOTE: "yes" })).toEqual({ allowRemote: true });
    expect(() => optionsFromEnv({ BUNO_ALLOW_REMOTE: "maybe" })).toThrow(/BUNO_ALLOW_REMOTE must be/);
  });
});

describe("runtimeLoadFilter", () => {
  test("matches scripts outside node_modules and the excluded directories", () => {
    // Absolute paths as Bun reports them on this platform (`D:\w\a.ts` on Windows).
    const p = (path: string) => resolve(path);
    const f = runtimeLoadFilter([p("/opt/buno (x)/src")]);
    expect(f.test(p("/w/a.ts"))).toBe(true);
    expect(f.test(p("/w/a.tsx"))).toBe(true);
    expect(f.test(p("/w/a.mts"))).toBe(true);
    expect(f.test(p("/w/a.mjs"))).toBe(true);
    expect(f.test(p("/w/a.jsx"))).toBe(true);
    expect(f.test(p("/w/a.cjs"))).toBe(false);
    expect(f.test(p("/w/a.cts"))).toBe(false);
    expect(f.test(p("/w/a.json"))).toBe(false);
    expect(f.test(p("/w/node_modules/p/a.js"))).toBe(false);
    expect(f.test("C:\\w\\node_modules\\p\\a.js")).toBe(false);
    expect(f.test(p("/opt/buno (x)/src/deno.ts"))).toBe(false);
    expect(f.test(p("/opt/buno (x)/srcx/deno.ts"))).toBe(true);
  });

  // Deno loads a local file of an unknown extension as JavaScript (@std/testing's `.snap` files).
  test("matches other extensions, but not Bun's own loaders or assets", () => {
    const p = (path: string) => resolve(path);
    const f = runtimeLoadFilter([p("/opt/buno/src")]);
    expect(f.test(p("/w/__snapshots__/a_test.ts.snap"))).toBe(true);
    expect(f.test(p("/w/page.tmpl"))).toBe(true);
    expect(f.test(p("/w/a.b.snap"))).toBe(true);
    for (const ext of ["json", "JSON", "jsonc", "txt", "toml", "yaml", "wasm", "node", "css", "html", "png", "Png", "svelte", "scss"]) {
      expect(f.test(p(`/w/a.${ext}`))).toBe(false);
    }
    expect(f.test(p("/w/a.snap?buno-typed-import"))).toBe(false);
    expect(f.test(p("/w/a.ts?buno-typed-import"))).toBe(false);
    expect(f.test(p("/w/LICENSE"))).toBe(false);
    expect(f.test(p("/w.d/LICENSE"))).toBe(false);
    expect(f.test(p("/w/node_modules/p/a.snap"))).toBe(false);
    expect(f.test(p("/opt/buno/src/a.snap"))).toBe(false);
  });

  test.if(process.platform === "win32")("on Windows, an excluded directory matches in any case", () => {
    const f = runtimeLoadFilter(["C:\\Buno\\src"]);
    expect(f.test("c:\\buno\\SRC\\deno.ts")).toBe(false);
    expect(f.test("c:\\buno\\srcx\\deno.ts")).toBe(true);
  });
});

describe("opt-in boundary", () => {
  test("buno and buno/polyfill never load src/imports", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const imports = transpiler.scanImports(readFileSync(file, "utf8"));
      for (const imp of imports) {
        if (!imp.path.startsWith(".") || imp.path.endsWith(".json")) continue;
        visit(Bun.resolveSync(imp.path, dirname(file)));
      }
    };
    visit(join(repo, "src/index.ts"));
    visit(join(repo, "src/polyfill.ts"));
    const offenders = [...seen].filter((f) => f.startsWith(join(repo, "src/imports")));
    expect(seen.size).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });
});
