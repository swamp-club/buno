// syncProject / `buno sync`: deno.json → package.json, bunfig.toml,
// member package.json files and tsconfig.json; idempotency, preservation
// of existing files, --check drift detection, and the CLI.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importMapDependency, isValidPackageName, syncProject } from "../../../src/imports/mod.ts";
import { lineDiff } from "../../../src/imports/sync.ts";
import { fixtures, repo, run } from "./_fixtures.ts";
import { type FakeRegistry, fixturePackages, startRegistry } from "./_registry.ts";

const cli = join(repo, "src/cli.ts");
let tmp: string;
let count = 0;

beforeAll(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "buno-sync-")));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A fresh copy of fixtures/imports/sync. */
function project(): string {
  const dir = join(tmp, `p${++count}`);
  cpSync(join(fixtures, "sync"), dir, { recursive: true });
  return dir;
}

const read = (p: string) => readFileSync(p, "utf8");
const json = (p: string) => JSON.parse(read(p)) as Record<string, unknown>;

const rootPackage = {
  name: "@fix/app",
  version: "1.4.0",
  private: true,
  type: "module",
  workspaces: ["packages/core", "packages/tool"],
  dependencies: {
    "@fix/core": "workspace:*",
    "@fix/dual": "npm:@jsr/fix__dual@^2.0.0",
    "@fix/tool": "workspace:*",
    "buno-test-isodep": "^1.0.0",
    iso2: "npm:buno-test-isodep@2.0.0",
  },
};

describe("importMapDependency", () => {
  test("names, aliases, subpath collapse and jsr", () => {
    expect(importMapDependency("zod", "npm:zod@^4.6.7")).toEqual({ name: "zod", value: "^4.6.7" });
    expect(importMapDependency("cel-js", "npm:@marcbachmann/cel-js@7.6.1")).toEqual({
      name: "cel-js",
      value: "npm:@marcbachmann/cel-js@7.6.1",
    });
    expect(importMapDependency("@std/assert", "jsr:@std/assert@^1.0.19")).toEqual({
      name: "@std/assert",
      value: "npm:@jsr/std__assert@^1.0.19",
    });
    expect(importMapDependency("react/jsx-runtime", "npm:react@^19.2.5/jsx-runtime")).toEqual({
      name: "react",
      value: "^19.2.5",
    });
    expect(importMapDependency("react-dom/server", "npm:react-dom@^19.2.5/server")).toEqual({
      name: "react-dom",
      value: "^19.2.5",
    });
    expect(importMapDependency("@std/path/", "jsr:/@std/path@^1.1.4/")).toEqual({
      name: "@std/path",
      value: "npm:@jsr/std__path@^1.1.4",
    });
    // Keys that are not package names fall back to the package's own name.
    expect(importMapDependency("$x", "npm:fzf")).toEqual({ name: "fzf", value: "latest" });
    expect(importMapDependency("Bad_Key", "jsr:@std/fmt@1")).toEqual({
      name: "@std/fmt",
      value: "npm:@jsr/std__fmt@1",
    });
    expect(importMapDependency("x", "./x.ts")).toBeUndefined();
    expect(importMapDependency("fs", "node:fs")).toBeUndefined();
  });

  test("isValidPackageName", () => {
    for (const ok of ["zod", "@std/path", "cel-js", "a.b", "@a/b-c_d"]) expect(isValidPackageName(ok)).toBe(true);
    for (const bad of ["React", "#lib", "a/b", "@a", "@a/", "", " x", "_x", ".x"]) {
      expect(isValidPackageName(bad)).toBe(false);
    }
  });
});

describe("syncProject", () => {
  test("writes package.json and bunfig.toml for a deno.json workspace, then is idempotent", async () => {
    const dir = project();
    // Discovery from a member directory finds the workspace root.
    const r = await syncProject({ root: join(dir, "packages/tool") });
    expect(r.rootDir).toBe(dir);
    expect(r.config).toBe(join(dir, "deno.jsonc"));
    expect(r.written).toBe(true);
    // Without --members the members have no package.json, so they are not workspaces.
    expect(r.warnings).toEqual([
      "packages/core has no package.json, so it is not listed in workspaces (use --members to write one)",
      "packages/tool has no package.json, so it is not listed in workspaces (use --members to write one)",
      `${
        join(dir, "packages/core/deno.json")
      }: "@fix/dual" wants npm:@jsr/fix__dual@1, keeping npm:@jsr/fix__dual@^2.0.0`,
    ]);
    expect(r.changed).toEqual([join(dir, "package.json"), join(dir, "bunfig.toml")]);
    const { workspaces: _w, ...withoutWorkspaces } = rootPackage;
    const deps = { ...rootPackage.dependencies } as Record<string, string>;
    delete deps["@fix/core"];
    delete deps["@fix/tool"];
    expect(read(join(dir, "package.json"))).toBe(
      `${JSON.stringify({ ...withoutWorkspaces, dependencies: deps }, null, 2)}\n`,
    );
    expect(read(join(dir, "bunfig.toml"))).toBe('[install.scopes]\n"@jsr" = "https://npm.jsr.io"\n');

    const again = await syncProject({ root: dir });
    expect(again.changed).toEqual([]);
    expect(again.written).toBe(false);
  });

  test("--members and --tsconfig", async () => {
    const dir = project();
    const r = await syncProject({ root: dir, members: true, tsconfig: true });
    expect(r.warnings).toEqual([]);
    expect(r.changed.map((p) => p.slice(dir.length + 1).replaceAll("\\", "/"))).toEqual([
      "packages/core/package.json",
      "packages/tool/package.json",
      "package.json",
      "bunfig.toml",
      "tsconfig.json",
    ]);
    expect(json(join(dir, "package.json"))).toEqual(rootPackage);
    expect(read(join(dir, "packages/core/package.json"))).toBe(`{
  "name": "@fix/core",
  "version": "0.2.0",
  "type": "module",
  "exports": {
    ".": "./mod.ts",
    "./util": "./util.ts"
  },
  "dependencies": {
    "@fix/dual": "npm:@jsr/fix__dual@1"
  }
}
`);
    expect(json(join(dir, "packages/tool/package.json"))).toEqual({
      name: "@fix/tool",
      type: "module",
      exports: "./mod.ts",
    });
    const ts = json(join(dir, "tsconfig.json")) as { compilerOptions: Record<string, unknown> };
    expect(ts.compilerOptions.paths).toEqual({
      "#lib/*": ["./src/lib/*"],
      greet: ["./src/greet.ts"],
      "@fix/core": ["./packages/core/mod.ts"],
      "@fix/core/util": ["./packages/core/util.ts"],
      "@fix/tool": ["./packages/tool/mod.ts"],
    });
    expect(ts.compilerOptions.jsx).toBe("react-jsx");
    expect(ts.compilerOptions.jsxImportSource).toBe("preact");
    expect(ts.compilerOptions.moduleResolution).toBe("bundler");

    const again = await syncProject({ root: dir, members: true, tsconfig: true });
    expect(again.changed).toEqual([]);
  });

  test("--scan adds inline npm:/jsr: imports of the module graph", async () => {
    const dir = project();
    await syncProject({ root: dir, members: true, scan: [join(dir, "src/main.ts")] });
    const deps = json(join(dir, "package.json")).dependencies as Record<string, string>;
    expect(deps["lazy-pkg"]).toBe("3.1.0");
    expect(deps["@fix/scanned"]).toBe("npm:@jsr/fix__scanned@^0.4");
    expect((await syncProject({ root: dir, members: true, scan: [join(dir, "src/main.ts")] })).changed).toEqual([]);
  });

  test("keeps unrelated content and key order of existing files", async () => {
    const dir = project();
    const pkg = `{
  "name": "my-app",
  "scripts": { "start": "bun src/main.ts" },
  "dependencies": {
    "zzz-first": "1.0.0",
    "buno-test-isodep": "^0.9.0",
    "iso2": "npm:buno-test-isodep@2.0.0"
  },
  "devDependencies": {
    "@fix/dual": "npm:@jsr/fix__dual@^2.0.0"
  },
  "workspaces": ["packages/*"],
  "trailing": true
}
`;
    writeFileSync(join(dir, "package.json"), pkg);
    const bunfig = '# my settings\n[test]\nroot = "test"\n\n[install]\nexact = true\n';
    writeFileSync(join(dir, "bunfig.toml"), bunfig);
    const tsconfig = `{
  // my comment
  "compilerOptions": { "strict": false, "paths": { "custom/*": ["./custom/*"] } },
  "include": ["src"],
}
`;
    writeFileSync(join(dir, "tsconfig.json"), tsconfig);

    const r = await syncProject({ root: dir, members: true, tsconfig: true });
    expect(r.changed).toContain(join(dir, "package.json"));
    const out = json(join(dir, "package.json"));
    expect(Object.keys(out)).toEqual(["name", "scripts", "dependencies", "devDependencies", "workspaces", "trailing"]);
    expect(out.name).toBe("my-app");
    // "packages/*" already covers both members; the unsorted dependencies keep their order.
    expect(out.workspaces).toEqual(["packages/*"]);
    expect(out.dependencies).toEqual({
      "zzz-first": "1.0.0",
      "buno-test-isodep": "^1.0.0",
      iso2: "npm:buno-test-isodep@2.0.0",
      "@fix/core": "workspace:*",
      "@fix/tool": "workspace:*",
    });
    expect(Object.keys(out.dependencies as object)[0]).toBe("zzz-first");
    // Already listed (in devDependencies): left where it is.
    expect(out.devDependencies).toEqual({ "@fix/dual": "npm:@jsr/fix__dual@^2.0.0" });

    expect(read(join(dir, "bunfig.toml"))).toBe(`${bunfig}\n[install.scopes]\n"@jsr" = "https://npm.jsr.io"\n`);
    const ts = json(join(dir, "tsconfig.json")) as { compilerOptions: Record<string, unknown>; include: unknown };
    expect(ts.include).toEqual(["src"]);
    expect(ts.compilerOptions.strict).toBe(false);
    expect(Object.keys(ts.compilerOptions.paths as object)[0]).toBe("custom/*");
    expect((ts.compilerOptions.paths as Record<string, unknown>).greet).toEqual(["./src/greet.ts"]);

    expect((await syncProject({ root: dir, members: true, tsconfig: true })).changed).toEqual([]);
  });

  test("a file already in sync is left byte for byte, whatever its formatting", async () => {
    const dir = project();
    await syncProject({ root: dir, members: true });
    const reformatted = JSON.stringify(json(join(dir, "package.json")), null, 4);
    writeFileSync(join(dir, "package.json"), reformatted);
    const tool = join(dir, "packages/tool/package.json");
    writeFileSync(tool, '{"exports":"./mod.ts","type":"module","name":"@fix/tool"}');
    const r = await syncProject({ root: dir, members: true });
    expect(r.changed).toEqual([]);
    expect(read(join(dir, "package.json"))).toBe(reformatted);
    expect(read(tool)).toBe('{"exports":"./mod.ts","type":"module","name":"@fix/tool"}');
  });

  test("a rewritten file keeps its indentation; a rewritten tsconfig.json with comments is a warning", async () => {
    const dir = project();
    const tabbed = '{\n\t"name": "tabbed",\n\t"scripts": {\n\t\t"start": "bun main.ts"\n\t}';
    writeFileSync(join(dir, "package.json"), `${tabbed}\n}\n`);
    const tsconfig = '{\n    // four spaces and a comment\n    "compilerOptions": { "strict": true }\n}\n';
    writeFileSync(join(dir, "tsconfig.json"), tsconfig);
    const r = await syncProject({ root: dir, tsconfig: true });
    expect(r.changed).toContain(join(dir, "package.json"));
    expect(read(join(dir, "package.json"))).toStartWith(`${tabbed},\n\t"`);
    expect(read(join(dir, "tsconfig.json"))).toStartWith('{\n    "compilerOptions": {\n        "strict": true,');
    const lost = `${join(dir, "tsconfig.json")}: its comments and trailing commas are not kept when sync rewrites it`;
    expect(r.warnings).toContain(lost);
    // Nothing to rewrite the second time: nothing to warn about.
    expect((await syncProject({ root: dir, tsconfig: true })).warnings).not.toContain(lost);
  });

  test("a comment block above a tsconfig.json does not set its indentation", async () => {
    const dir = project();
    const tsconfig = '/*\n * Shared settings.\n */\n{\n    "compilerOptions": { "strict": true }\n}\n';
    writeFileSync(join(dir, "tsconfig.json"), tsconfig);
    await syncProject({ root: dir, tsconfig: true });
    expect(read(join(dir, "tsconfig.json"))).toStartWith('{\n    "compilerOptions": {\n        "strict": true,');
  });

  test("a negated workspaces pattern covers no member", async () => {
    const dir = project();
    await syncProject({ root: dir, members: true });
    const pkg = json(join(dir, "package.json"));
    // It matches every path but the one it excludes; packages/tool still has to be listed.
    const workspaces = ["packages/core", "!packages/legacy"];
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, workspaces }));
    await syncProject({ root: dir, members: true });
    expect(json(join(dir, "package.json")).workspaces).toEqual(["packages/core", "!packages/legacy", "packages/tool"]);
  });

  test("check reports drift and writes nothing", async () => {
    const dir = project();
    const fresh = await syncProject({ root: dir, check: true });
    expect(fresh.changed).toEqual([join(dir, "package.json"), join(dir, "bunfig.toml")]);
    expect(fresh.written).toBe(false);
    expect(existsSync(join(dir, "package.json"))).toBe(false);
    expect(existsSync(join(dir, "bunfig.toml"))).toBe(false);

    await syncProject({ root: dir, members: true });
    expect((await syncProject({ root: dir, members: true, check: true })).changed).toEqual([]);

    // A new import-map entry is drift in the root package.json only.
    const config = join(dir, "deno.jsonc");
    writeFileSync(config, read(config).replace('"greet":', '"newdep": "npm:new-dep@^3",\n    "greet":'));
    const before = read(join(dir, "package.json"));
    const drift = await syncProject({ root: dir, members: true, check: true });
    expect(drift.changed).toEqual([join(dir, "package.json")]);
    expect(read(join(dir, "package.json"))).toBe(before);
    expect(JSON.parse(drift.files.find((f) => f.changed)!.after).dependencies["newdep"]).toBe("npm:new-dep@^3");
    // So is a version bump in a member.
    const core = join(dir, "packages/core/deno.json");
    writeFileSync(core, read(core).replace("jsr:@fix/dual@1", "jsr:@fix/dual@1.5"));
    expect((await syncProject({ root: dir, members: true, dryRun: true })).changed).toEqual([
      join(dir, "packages/core/package.json"),
      join(dir, "package.json"),
    ]);
  });

  test("a member's existing package.json name is the workspace dependency", async () => {
    const dir = join(tmp, `ws${++count}`);
    mkdirSync(join(dir, "packages/core"), { recursive: true });
    mkdirSync(join(dir, "packages/bare"), { recursive: true });
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({ workspace: ["./packages/core", "./packages/bare"], imports: { zod: "npm:zod@^4" } }),
    );
    writeFileSync(join(dir, "packages/core/deno.json"), JSON.stringify({ name: "@x/core", exports: "./mod.ts" }));
    writeFileSync(join(dir, "packages/core/package.json"), JSON.stringify({ name: "core-pkg" }));
    writeFileSync(join(dir, "packages/bare/deno.json"), JSON.stringify({ name: "@x/bare", exports: "./mod.ts" }));
    writeFileSync(join(dir, "packages/bare/package.json"), JSON.stringify({ private: true }));
    const r = await syncProject({ root: dir, dryRun: true });
    const pkg = JSON.parse(r.files.find((f) => f.path === join(dir, "package.json"))!.after) as {
      dependencies: Record<string, string>;
    };
    // "@x/core@workspace:*" would fail bun install: Bun knows the member as core-pkg.
    expect(pkg.dependencies).toEqual({ "core-pkg": "workspace:*", zod: "^4" });
    expect(r.warnings.join("\n")).toContain('names the member "core-pkg" but its deno.json says "@x/core"');
    expect(r.warnings.join("\n")).toContain('packages/bare/package.json has no "name"');
    // --members writes the deno.json name into the member's package.json, so that name is used.
    const m = await syncProject({ root: dir, members: true, dryRun: true });
    expect(JSON.parse(m.files.find((f) => f.path === join(dir, "package.json"))!.after).dependencies).toEqual({
      "@x/bare": "workspace:*",
      "@x/core": "workspace:*",
      zod: "^4",
    });
  });

  test("scoped import-map entries are dependencies too; a conflicting version is a warning", async () => {
    const dir = join(tmp, `sc${++count}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({
        imports: { zod: "npm:zod@^4" },
        scopes: { "./legacy/": { pad: "npm:left-pad@1", zod: "npm:zod@^3" } },
      }),
    );
    const r = await syncProject({ root: dir, dryRun: true });
    const pkg = JSON.parse(r.files.find((f) => f.path === join(dir, "package.json"))!.after) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies).toEqual({ pad: "npm:left-pad@1", zod: "^4" });
    expect(r.warnings).toEqual([`${join(dir, "deno.json")} (scope "./legacy/"): "zod" wants ^3, keeping ^4`]);
  });

  test("tsconfig paths are relative to an existing baseUrl", async () => {
    const dir = join(tmp, `bu${++count}`);
    mkdirSync(join(dir, "src/lib"), { recursive: true });
    writeFileSync(
      join(dir, "deno.json"),
      JSON.stringify({ imports: { greet: "./src/lib/greet.ts", "#lib/": "./src/lib/" } }),
    );
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
    writeFileSync(join(dir, "src/lib/greet.ts"), 'export const greeting = "hello from greet";\n');
    writeFileSync(join(dir, "src/main.ts"), 'import { greeting } from "greet";\nconsole.log(greeting);\n');
    const r = await syncProject({ root: dir, tsconfig: true });
    expect(r.changed).toContain(join(dir, "tsconfig.json"));
    expect(json(join(dir, "tsconfig.json")).compilerOptions).toEqual({
      baseUrl: "./src",
      paths: { greet: ["./lib/greet.ts"], "#lib/*": ["./lib/*"] },
    });
    // Bun resolves the synced paths against baseUrl.
    const out = await run(["--no-install", "src/main.ts"], dir);
    expect(out.stderr).toBe("");
    expect(out.stdout.trim()).toBe("hello from greet");
  });

  test("no deno.json is an error", async () => {
    await expect(syncProject({ root: tmpdir() })).rejects.toThrow(/No deno\.json or deno\.jsonc/);
  });
});

describe("syncProject --install (local registry)", () => {
  let registry: FakeRegistry;
  beforeAll(() => {
    registry = startRegistry(fixturePackages());
  });
  afterAll(() => registry.stop());

  test("bun install succeeds and every import-map entry resolves", async () => {
    const dir = project();
    // An existing @jsr scope (here: the local registry) is kept.
    writeFileSync(join(dir, "bunfig.toml"), `[install.scopes]\n"@jsr" = ${JSON.stringify(registry.url)}\n`);
    const r = await syncProject({
      root: dir,
      members: true,
      install: true,
      env: { NPM_CONFIG_REGISTRY: registry.url, BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache") },
    });
    expect(r.installed).toBe(true);
    expect(r.changed).not.toContain(join(dir, "bunfig.toml"));
    // Workspaces may use Bun's isolated linker, so check what the files say, not where they are.
    const text = (spec: string, from = dir) => read(Bun.resolveSync(spec, from));
    expect(text("buno-test-isodep")).toContain('"isodep@1"');
    expect(text("buno-test-isodep/extra")).toContain('"isodep@1/extra"');
    expect(text("iso2")).toContain('"isodep@2"');
    expect(text("@fix/dual/sub")).toContain('"@fix/dual@2/sub"');
    expect(Bun.resolveSync("@fix/core/util", dir)).toBe(join(dir, "packages/core/util.ts"));
    expect(Bun.resolveSync("@fix/tool", dir)).toBe(join(dir, "packages/tool/mod.ts"));
    // The member's own @fix/dual@1 is installed for the member.
    expect(text("@fix/dual", join(dir, "packages/core"))).toContain('"@fix/dual@1"');
    expect(text("@fix/dual")).toContain('"@fix/dual@2+"');
  });
});

describe("buno CLI", () => {
  test("help", async () => {
    const top = await run([cli, "--help"], tmp);
    expect(top.code).toBe(0);
    expect(top.stdout).toContain("sync");
    const help = await run([cli, "sync", "--help"], tmp);
    expect(help.code).toBe(0);
    for (const flag of ["--install", "--check", "--dry-run", "--scan", "--root", "--members", "--tsconfig"]) {
      expect(help.stdout).toContain(flag);
    }
    expect((await run([cli, "prepare", "--help"], tmp)).stdout).toContain("--cache-dir");
    const unknown = await run([cli, "frobnicate"], tmp);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown command "frobnicate"');
    const badFlag = await run([cli, "sync", "--nope"], tmp);
    expect(badFlag.code).toBe(1);
  });

  test("sync --check, --dry-run, sync, then --check passes", async () => {
    const dir = project();
    const check = await run([cli, "sync", "--check", "--members"], dir);
    expect(check.code).toBe(1);
    expect(check.stderr).toContain("out of date");
    expect(check.stderr).toContain(join("packages", "core", "package.json"));
    expect(check.stderr).toContain("bunfig.toml");
    expect(existsSync(join(dir, "package.json"))).toBe(false);

    const dry = await run([cli, "sync", "--dry-run", "--members", "--root", dir], tmp);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("would create");
    expect(dry.stdout).toContain('+   "name": "@fix/app",');
    expect(existsSync(join(dir, "package.json"))).toBe(false);

    const sync = await run([cli, "sync", "--members", "--tsconfig"], dir);
    expect(sync.stderr).toBe("");
    expect(sync.code).toBe(0);
    expect(sync.stdout).toContain("created package.json");
    expect(json(join(dir, "package.json"))).toEqual(rootPackage);

    const ok = await run([cli, "sync", "--check", "--members", "--tsconfig"], dir);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("up to date");
    expect((await run([cli, "sync", "--members", "--tsconfig"], dir)).stdout).toContain("up to date");
  });

  test("prepare --no-install --json", async () => {
    const cacheDir = join(tmp, "cli-cache");
    const r = await run(
      [cli, "prepare", join(fixtures, "install/single.ts"), "--cache-dir", cacheDir, "--no-install", "--json"],
      tmp,
    );
    expect(r.stderr).toBe("");
    const out = JSON.parse(r.stdout) as { installed: boolean; aliases: Record<string, string> };
    expect(out.installed).toBe(false);
    expect(out.aliases["npm:buno-test-isodep@1"]).toBe("__buno_npm_buno-test-isodep_1");
    expect(existsSync(join(cacheDir, "buno-aliases.json"))).toBe(true);
    expect((await run([cli, "prepare"], tmp)).code).toBe(2);
  });
});

describe("lineDiff", () => {
  test("marks removed and added lines with context", () => {
    expect(lineDiff("a\nb\nc\n", "a\nB\nc\n")).toBe("  a\n- b\n+ B\n  c");
    expect(lineDiff(undefined, "x\n")).toBe("+ x");
    const long = Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n");
    expect(lineDiff(long, long.replace("l9", "L9"))).toBe("  …\n  l7\n  l8\n- l9\n+ L9");
  });
});
