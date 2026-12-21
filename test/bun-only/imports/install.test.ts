// prepareExtensionDeps against a local registry (Bun.serve + generated
// tarballs): version-isolated installs, the cache-hit fast path, shared
// caches, and the prepared cache driving the plugin at runtime and in
// Bun.build.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDenoImportsPlugin,
  installPackages,
  parsePackageSpecifier,
  prepareExtensionDeps,
  type PrepareExtensionDepsOptions,
  readAliasManifest,
} from "../../../src/imports/mod.ts";
import { withInstallLock } from "../../../src/imports/install.ts";
import { type FakeRegistry, fixturePackages, startRegistry } from "./_registry.ts";
import { fixtures, repo, run } from "./_fixtures.ts";

const single = join(fixtures, "install/single.ts");
const expected = {
  v1: "isodep@1",
  e1: "isodep@1/extra",
  v2: "isodep@2",
  d1: "@fix/dual@1",
  d2: "@fix/dual@2+base@1.2.0",
  s2: "@fix/dual@2/sub",
  late: "isodep@1",
};

let registry: FakeRegistry;
let tmp: string;

beforeAll(() => {
  registry = startRegistry(fixturePackages());
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "buno-install-")));
});
afterAll(() => {
  registry.stop();
  rmSync(tmp, { recursive: true, force: true });
});

function prepare(entries: string | string[], cacheDir: string, extra: Partial<PrepareExtensionDepsOptions> = {}) {
  return prepareExtensionDeps(entries, {
    cacheDir,
    jsrRegistry: registry.url,
    env: { NPM_CONFIG_REGISTRY: registry.url, BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache") },
    ...extra,
  });
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function version(cacheDir: string, alias: string): string {
  return (json(join(cacheDir, "node_modules", alias, "package.json")) as { version: string }).version;
}

/** Writes a one-file extension under tmp. */
function extension(name: string, source: string): string {
  const file = join(tmp, "ext", name);
  mkdirSync(join(tmp, "ext"), { recursive: true });
  writeFileSync(file, source);
  return file;
}

describe("prepareExtensionDeps", () => {
  const cacheDir = () => join(tmp, "cache-single");

  test("installs conflicting npm: and jsr: versions side by side", async () => {
    const r = await prepare(single, cacheDir());
    expect(r.installed).toBe(true);
    expect(r.cacheDir).toBe(cacheDir());
    expect(r.remote).toEqual([]);
    expect(r.specifiers).toEqual([
      "jsr:@fix/dual@1",
      "jsr:@fix/dual@2.0.0",
      "npm:buno-test-isodep@1",
      "npm:buno-test-isodep@2.0.0",
      "npm:buno-test-isodep@^1.0.0",
    ]);
    expect(r.aliases).toEqual({
      "jsr:@fix/dual@1": "__buno_jsr_fix__dual_1",
      "jsr:@fix/dual@2.0.0": "__buno_jsr_fix__dual_2_0_0",
      "npm:buno-test-isodep@1": "__buno_npm_buno-test-isodep_1",
      "npm:buno-test-isodep@2.0.0": "__buno_npm_buno-test-isodep_2_0_0",
      "npm:buno-test-isodep@^1.0.0": r.aliases["npm:buno-test-isodep@^1.0.0"]!,
    });
    expect(r.aliases["npm:buno-test-isodep@^1.0.0"]).toMatch(/^__buno_npm_buno-test-isodep__1_0_0_[0-9a-f]{8}$/);

    expect(json(join(cacheDir(), "package.json"))).toEqual({
      private: true,
      dependencies: {
        __buno_jsr_fix__dual_1: "npm:@jsr/fix__dual@1",
        __buno_jsr_fix__dual_2_0_0: "npm:@jsr/fix__dual@2.0.0",
        "__buno_npm_buno-test-isodep_1": "npm:buno-test-isodep@1",
        "__buno_npm_buno-test-isodep_2_0_0": "npm:buno-test-isodep@2.0.0",
        [r.aliases["npm:buno-test-isodep@^1.0.0"]!]: "npm:buno-test-isodep@^1.0.0",
        // Each package under its own name too, at the first version (the copy peers resolve to).
        "@jsr/fix__dual": "npm:@jsr/fix__dual@1",
        "buno-test-isodep": "npm:buno-test-isodep@1",
      },
    });
    expect(readFileSync(join(cacheDir(), "bunfig.toml"), "utf8")).toBe(
      `[install.scopes]\n"@jsr" = ${JSON.stringify(registry.url)}\n`,
    );
    expect(json(join(cacheDir(), "buno-aliases.json"))).toEqual({ aliases: r.aliases });
    expect(readAliasManifest(cacheDir())).toEqual(r.aliases);

    expect(version(cacheDir(), "__buno_npm_buno-test-isodep_1")).toBe("1.0.0");
    expect(version(cacheDir(), "__buno_npm_buno-test-isodep_2_0_0")).toBe("2.0.0");
    expect(version(cacheDir(), "__buno_jsr_fix__dual_1")).toBe("1.0.0");
    expect(version(cacheDir(), "__buno_jsr_fix__dual_2_0_0")).toBe("2.0.0");
    expect(Bun.resolveSync("__buno_jsr_fix__dual_2_0_0/sub", cacheDir())).toEndWith("sub.js");
    expect(version(cacheDir(), "buno-test-isodep")).toBe("1.0.0");
    expect(version(cacheDir(), "@jsr/fix__dual")).toBe("1.0.0");
  });

  test("cache hit: an unchanged dependency set does not run bun install", async () => {
    const before = registry.requests.length;
    // A bun that does not exist: running it would throw.
    const r = await prepare(single, cacheDir(), { bunPath: join(tmp, "no-such-bun") });
    expect(r.installed).toBe(false);
    expect(registry.requests.length).toBe(before);
    expect(Object.keys(r.aliases).length).toBe(5);
  });

  test("a package missing from node_modules triggers a reinstall", async () => {
    rmSync(join(cacheDir(), "node_modules", "__buno_jsr_fix__dual_1"), { recursive: true, force: true });
    const r = await prepare(single, cacheDir());
    expect(r.installed).toBe(true);
    expect(version(cacheDir(), "__buno_jsr_fix__dual_1")).toBe("1.0.0");
  });

  test("extensions sharing a cache keep each other's packages", async () => {
    const dir = join(tmp, "cache-shared");
    const a = extension("a.ts", 'export { version } from "npm:buno-test-isodep@1";\n');
    const b = extension("b.ts", 'export { dual } from "jsr:@fix/dual@2.0.0";\n');
    const ra = await prepare(a, dir);
    expect(ra.specifiers).toEqual(["npm:buno-test-isodep@1"]);
    const rb = await prepare(b, dir);
    expect(rb.installed).toBe(true);
    expect(rb.specifiers).toEqual(["jsr:@fix/dual@2.0.0"]);
    expect(rb.aliases).toEqual({
      "jsr:@fix/dual@2.0.0": "__buno_jsr_fix__dual_2_0_0",
      "npm:buno-test-isodep@1": "__buno_npm_buno-test-isodep_1",
    });
    expect(version(dir, "__buno_npm_buno-test-isodep_1")).toBe("1.0.0");
    expect(version(dir, "__buno_jsr_fix__dual_2_0_0")).toBe("2.0.0");
    // Preparing the first extension again is a cache hit: the union is unchanged.
    expect((await prepare(a, dir)).installed).toBe(false);
  });

  test("concurrent prepares into one cache directory merge their packages", async () => {
    const dir = join(tmp, "cache-concurrent");
    const a = extension("c1.ts", 'export { version } from "npm:buno-test-isodep@2.0.0";\n');
    const b = extension("c2.ts", 'export { dual } from "jsr:@fix/dual@1";\n');
    const [ra, rb] = await Promise.all([prepare(a, dir), prepare(b, dir)]);
    expect(ra.installed && rb.installed).toBe(true);
    expect(Object.keys(readAliasManifest(dir)).sort()).toEqual(["jsr:@fix/dual@1", "npm:buno-test-isodep@2.0.0"]);
    expect(version(dir, "__buno_npm_buno-test-isodep_2_0_0")).toBe("2.0.0");
    expect(version(dir, "__buno_jsr_fix__dual_1")).toBe("1.0.0");
    expect(existsSync(join(dir, ".buno-install.lock"))).toBe(false);
  });

  test("install: false writes the manifests only; externals and remote URLs are reported", async () => {
    const dir = join(tmp, "cache-noinstall");
    const r = await prepare(join(fixtures, "scan/single/ext.ts"), dir, { install: false, external: ["npm:zod*"] });
    expect(r.installed).toBe(false);
    expect(r.remote).toEqual(["https://example.com/remote.ts"]);
    expect(r.specifiers).not.toContain("npm:zod@4");
    const deps = (json(join(dir, "package.json")) as { dependencies: Record<string, string> }).dependencies;
    expect(Object.entries(deps).filter(([k]) => k.startsWith("__buno_")).map(([, v]) => v)).toEqual([
      "npm:@jsr/fix__dual@2",
      "npm:@jsr/fix__reexported@^0.3",
      "npm:buno-test-isodep@1",
      "npm:lazy-pkg@3.1.0",
    ]);
    expect(Object.entries(deps).filter(([k]) => !k.startsWith("__buno_"))).toEqual([
      ["@jsr/fix__dual", "npm:@jsr/fix__dual@2"],
      ["@jsr/fix__reexported", "npm:@jsr/fix__reexported@^0.3"],
      ["buno-test-isodep", "npm:buno-test-isodep@1"],
      ["lazy-pkg", "npm:lazy-pkg@3.1.0"],
    ]);
    expect(readAliasManifest(dir)).toEqual(r.aliases);
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
  });

  test("an extension without packages needs no install", async () => {
    const dir = join(tmp, "cache-empty");
    const r = await prepare(extension("plain.ts", 'import { join } from "node:path";\nexport const j = join;\n'), dir);
    expect(r).toMatchObject({ installed: false, aliases: {}, specifiers: [] });
  });

  test("a failed install throws and leaves the alias manifest as it was", async () => {
    const dir = join(tmp, "cache-shared");
    const before = readAliasManifest(dir);
    const bad = extension("bad.ts", 'export * from "npm:buno-test-missing@1";\n');
    await expect(prepare(bad, dir)).rejects.toThrow(/bun install failed/);
    expect(readAliasManifest(dir)).toEqual(before);
    // The next prepare without the bad package recovers.
    const a = extension("a.ts", 'export { version } from "npm:buno-test-isodep@1";\n');
    const r = await prepare(a, dir);
    expect(Object.keys(r.aliases).sort()).toEqual(Object.keys(before).sort());
  });
});

describe("specifiers option", () => {
  test("installs extra npm:/jsr: specifiers (e.g. prefetchRemote's packages) with the extension's", async () => {
    const dir = join(tmp, "cache-extra");
    const ext = extension("noimports.ts", "export const n = 1;\n");
    const r = await prepare(ext, dir, { specifiers: ["npm:buno-test-isodep@2.0.0/extra", "jsr:/@fix/dual@1"] });
    expect(r.installed).toBe(true);
    expect(r.specifiers).toEqual(["jsr:@fix/dual@1", "npm:buno-test-isodep@2.0.0"]);
    expect(Object.keys(r.aliases)).toEqual(["jsr:@fix/dual@1", "npm:buno-test-isodep@2.0.0"]);
    expect(version(dir, "__buno_npm_buno-test-isodep_2_0_0")).toBe("2.0.0");
    await expect(prepare(ext, dir, { specifiers: ["zod@4"] })).rejects.toThrow(/not an npm: or jsr: specifier: zod@4/);
  });
});

describe("shared instances", () => {
  // Deno gives an extension and the packages that depend on one of its packages
  // (peer dependencies: react for react-dom) one instance of it.
  test("a package and its peer-dependent share one instance at the requested version", async () => {
    const peers = startRegistry([
      ...["1.0.0", "1.1.0"].map((v) => ({
        name: "buno-test-core",
        version: v,
        files: { "index.js": `export const token = {};\nexport const version = "core@${v}";\n` },
      })),
      {
        name: "buno-test-plugin",
        version: "1.0.0",
        peerDependencies: { "buno-test-core": "^1.0.0" },
        files: { "index.js": 'export { token as pluginToken } from "buno-test-core";\n' },
      },
    ]);
    try {
      const ext = extension(
        "peers.ts",
        'import { token, version } from "npm:buno-test-core@1.0.0";\n' +
          'import { pluginToken } from "npm:buno-test-plugin@1.0.0";\n' +
          "console.log(JSON.stringify({ version, shared: token === pluginToken }));\n",
      );
      const dir = join(tmp, "cache-peers");
      const deps = await prepareExtensionDeps(ext, {
        cacheDir: dir,
        config: false,
        env: { NPM_CONFIG_REGISTRY: peers.url, BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache") },
      });
      expect(json(join(dir, "package.json"))).toMatchObject({
        dependencies: {
          "buno-test-core": "npm:buno-test-core@1.0.0",
          "buno-test-plugin": "npm:buno-test-plugin@1.0.0",
        },
      });
      const want = { version: "core@1.0.0", shared: true };

      const env = { BUNO_DENO_CONFIG: "none", BUNO_IMPORTS_CACHE_DIR: dir };
      const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), ext], tmp, env);
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout)).toEqual(want);

      const result = await Bun.build({
        entrypoints: [ext],
        target: "bun",
        plugins: [createDenoImportsPlugin({ cacheDir: deps.cacheDir, config: false })],
      });
      expect(result.success).toBe(true);
      const out = join(tmp, "bundle", "peers.js");
      mkdirSync(join(tmp, "bundle"), { recursive: true });
      await Bun.write(out, await result.outputs[0]!.text());
      const b = await run(["--no-install", out], join(tmp, "bundle"));
      expect(b.stderr).toBe("");
      expect(JSON.parse(b.stdout)).toEqual(want);
    } finally {
      peers.stop();
    }
  });
});

describe("cross-process install lock", () => {
  function staleLock(dir: string, pid: string, ageMs: number): void {
    const lock = join(dir, ".buno-install.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), pid);
    const then = new Date(Date.now() - ageMs);
    utimesSync(join(lock, "pid"), then, then);
    utimesSync(lock, then, then);
  }

  test.each([
    ["pid 1 (a restarted container's init)", "1"],
    ["this process's own pid (reused after a crash)", String(process.pid)],
    ["an empty pid file", ""],
  ])("a lock that stopped refreshing is stale, even with %s", async (_, pid) => {
    const dir = realpathSync(mkdtempSync(join(tmp, "lock-")));
    staleLock(dir, pid, 120_000);
    const start = Date.now();
    expect(await withInstallLock(dir, 2_000, async () => "ran")).toBe("ran");
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(existsSync(join(dir, ".buno-install.lock"))).toBe(false);
  });

  test("a fresh lock held by a live process is waited for", async () => {
    const dir = realpathSync(mkdtempSync(join(tmp, "lock-")));
    staleLock(dir, String(process.pid), 0);
    await expect(withInstallLock(dir, 300, async () => "ran")).rejects.toThrow(
      /Timed out waiting for the install lock/,
    );
  });

  test("a dead pid written by another host is not proof: its fresh lock is waited for", async () => {
    const dir = realpathSync(mkdtempSync(join(tmp, "lock-")));
    const dead = Bun.spawn([process.execPath, "-e", "0"]);
    await dead.exited;
    // Dead here, but the pid belongs to another host's (or container's) process table.
    staleLock(dir, `${dead.pid} some-id not-${hostname()}`, 0);
    await expect(withInstallLock(dir, 300, async () => "ran")).rejects.toThrow(
      /Timed out waiting for the install lock/,
    );
    // Once that owner stops refreshing it, the lock is stale like any other.
    staleLock(dir, `${dead.pid} some-id not-${hostname()}`, 120_000);
    expect(await withInstallLock(dir, 2_000, async () => "ran")).toBe("ran");
  });

  test("processes taking over one stale lock never overlap", async () => {
    const dir = realpathSync(mkdtempSync(join(tmp, "lock-")));
    const dead = Bun.spawn([process.execPath, "-e", "0"]);
    await dead.exited;
    staleLock(dir, String(dead.pid), 0);
    const log = join(dir, "log");
    const script = join(dir, "worker.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { withInstallLock } from ${JSON.stringify(join(repo, "src/imports/install.ts"))};
await withInstallLock(${JSON.stringify(dir)}, 30_000, async () => {
  appendFileSync(${JSON.stringify(log)}, "enter " + process.pid + "\\n");
  await Bun.sleep(100);
  appendFileSync(${JSON.stringify(log)}, "exit " + process.pid + "\\n");
});
`,
    );
    const results = await Promise.all(Array.from({ length: 6 }, () => run([script], dir)));
    for (const r of results) expect(r.stderr).toBe("");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.length).toBe(12);
    for (let i = 0; i < lines.length; i += 2) {
      const pid = lines[i]!.split(" ")[1];
      expect([lines[i], lines[i + 1]]).toEqual([`enter ${pid}`, `exit ${pid}`]);
    }
  });
});

describe("a prepared cache drives the plugin", () => {
  const cacheDir = () => join(tmp, "cache-single");

  test("runtime: bun --preload buno/imports with BUNO_IMPORTS_CACHE_DIR", async () => {
    const env = { BUNO_DENO_CONFIG: "none", BUNO_IMPORTS_CACHE_DIR: cacheDir() };
    const without = await run(["--no-install", single], tmp, { BUNO_DENO_CONFIG: "none" });
    expect(without.code).not.toBe(0);

    const r = await run(["--no-install", "--preload", join(repo, "src/imports.ts"), single], tmp, env);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(expected);
  });

  test("Bun.build with createDenoImportsPlugin({ cacheDir, aliases })", async () => {
    const prepared = await prepare(single, cacheDir());
    expect(prepared.installed).toBe(false);
    const result = await Bun.build({
      entrypoints: [single],
      target: "bun",
      plugins: [createDenoImportsPlugin({ cacheDir: prepared.cacheDir, aliases: prepared.aliases, config: false })],
    });
    expect(result.logs.map(String)).toEqual([]);
    expect(result.success).toBe(true);
    const out = join(tmp, "bundle", "single.js");
    mkdirSync(join(tmp, "bundle"), { recursive: true });
    await Bun.write(out, await result.outputs[0]!.text());
    const r = await run(["--no-install", out], join(tmp, "bundle"));
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(expected);
  });
});

describe("installPackages", () => {
  const options = (cacheDir: string, extra: Record<string, unknown> = {}) => ({
    cacheDir,
    jsrRegistry: registry.url,
    env: { NPM_CONFIG_REGISTRY: registry.url, BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache") },
    ...extra,
  });

  test("merges packages into the cache's alias map, ignoring subpaths, and skips installed ones", async () => {
    const cacheDir = join(tmp, "cache-packages");
    await prepare(extension("one.ts", 'import { version } from "npm:buno-test-isodep@1";\nexport { version };\n'), cacheDir);
    const r = await installPackages(["npm:buno-test-isodep@2.0.0/extra", "jsr:@fix/dual@1"], options(cacheDir));
    expect(r.installed).toBe(true);
    expect(r.specifiers).toEqual(["jsr:@fix/dual@1", "npm:buno-test-isodep@2.0.0"]);
    expect(Object.keys(r.aliases).sort()).toEqual(["jsr:@fix/dual@1", "npm:buno-test-isodep@1", "npm:buno-test-isodep@2.0.0"]);
    expect(readAliasManifest(cacheDir)).toEqual(r.aliases);
    expect(version(cacheDir, "__buno_npm_buno-test-isodep_2_0_0")).toBe("2.0.0");
    // The earlier extension keeps its package under its own name.
    expect(version(cacheDir, "buno-test-isodep")).toBe("1.0.0");

    const again = await installPackages(
      [parsePackageSpecifier("npm:buno-test-isodep@2.0.0")!],
      options(cacheDir, { bunPath: join(tmp, "no-such-bun") }),
    );
    expect(again.installed).toBe(false);
  });

  test("rejects anything but npm: and jsr: specifiers", async () => {
    await expect(installPackages(["zod"], options(join(tmp, "cache-bad")))).rejects.toThrow(
      "installPackages: not an npm: or jsr: specifier: zod",
    );
  });
});
