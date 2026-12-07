// Runtime mode: `bun --preload ./src/imports.ts <entry>` in a child process.
// Bun only calls runtime onResolve for the entry, so these prove the onLoad
// rewriting; each fixture fails to run without the preload.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { optionsFromEnv, remoteModeFor, runtimeLoadFilter } from "../../../src/imports/mod.ts";
import { cache, project, projectOutput, repo, run, versions, versionsOutput } from "./_fixtures.ts";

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

  test("an unresolvable npm: import fails with the resolver's message", async () => {
    const r = await run(["--preload", preload, "missing.ts"], versions, {
      BUNO_DENO_CONFIG: "none",
      BUNO_IMPORTS_CACHE_DIR: cache,
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('Cannot resolve "npm:isodep@9"');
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
