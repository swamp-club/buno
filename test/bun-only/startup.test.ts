// The deterministic startup checks of scripts/bench-startup.ts (static
// graph, require.cache with a positive control, module-count budget, bundle
// top-level imports), so plain `bun test` catches an eager import; timing is
// left to `bun run bench:startup`. Also the scanner in
// scripts/lib/module_graph.ts and the `-e ""` pitfall it avoids.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleImports, normalizeBuiltin, staticGraph } from "../../scripts/lib/module_graph.ts";
import { bundleChecks, type Check, readBudget, runtimeChecks, staticChecks } from "../../scripts/lib/startup.ts";

const failures = (checks: Check[]) => checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);

describe("module graph scanner", () => {
  test("follows import/export statements, defers require() and import(), drops type-only imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-graph-"));
    try {
      writeFileSync(
        join(dir, "a.ts"),
        [
          'import type * as net from "node:net";',
          'import { type TLSSocket } from "node:tls";',
          'import { readFileSync } from "fs";',
          'export * from "./b.ts";',
          'const zlib = () => require("node:zlib");',
          'export const lazy = () => import("./c.ts");',
          "export type T = net.Socket | TLSSocket;",
          "readFileSync; zlib;",
        ].join("\n"),
      );
      writeFileSync(join(dir, "b.ts"), 'import { tmpdir } from "node:os";\nimport "bun:ffi";\nexport const b = tmpdir;\n');
      writeFileSync(join(dir, "c.ts"), 'import "node:http";\n');
      const g = staticGraph(join(dir, "a.ts"));
      expect(g.modules).toEqual([join(dir, "a.ts"), join(dir, "b.ts")]);
      expect([...g.builtins.keys()].sort()).toEqual(["bun:ffi", "node:fs", "node:os"]);
      expect(g.deferred.map((d) => [d.kind, d.specifier])).toEqual([
        ["require-call", "node:zlib"],
        ["dynamic-import", "./c.ts"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes builtin specifiers", () => {
    expect(normalizeBuiltin("tls")).toBe("node:tls");
    expect(normalizeBuiltin("node:tls")).toBe("node:tls");
    expect(normalizeBuiltin("bun:ffi")).toBe("bun:ffi");
    expect(normalizeBuiltin("bun")).toBe("bun");
    expect(normalizeBuiltin("zod")).toBeUndefined();
    expect(normalizeBuiltin("./tls.ts")).toBeUndefined();
  });

  test("bundleImports reads top-level imports only, not __require() or source in template strings", () => {
    const code = [
      'import * as net from "net";',
      'import { x } from "zod";',
      "var init = () => { mod = __require(\"tls\"); };",
      'var WORKER = `\nimport { CFunction } from "bun:ffi";\n`;',
    ].join("\n");
    expect(bundleImports(code)).toEqual(["node:net", "zod"]);
  });
});

describe("startup graph of buno/polyfill and buno", () => {
  test("static: allowlisted builtins only, no lazy module, within the module budget", async () => {
    const { checks } = staticChecks(await readBudget());
    expect(failures(checks)).toEqual([]);
  });

  test("runtime: require.cache after the preload, with a positive control", () => {
    const { results } = staticChecks({ modules: {}, platforms: {} });
    const { checks } = runtimeChecks(results.find((r) => r.entry === "src/polyfill.ts")!.modules);
    expect(failures(checks)).toEqual([]);
  }, 30_000);

  test("bundle: Bun.build does not hoist a heavy builtin to the top level", async () => {
    const { checks } = await bundleChecks();
    expect(failures(checks)).toEqual([]);
  }, 30_000);

  // Bun 1.4.5 treats an empty -e as absent: it prints help and runs no
  // preload, so `bun --preload buno/polyfill -e ""` would measure nothing.
  test('`bun -e ""` skips preloads; `bun -e 0` runs them', () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-preload-"));
    try {
      const preload = join(dir, "p.ts");
      writeFileSync(preload, 'process.stdout.write("preloaded\\n");\n');
      const run = (code: string) =>
        Bun.spawnSync([process.execPath, "--preload", preload, "-e", code], { stdout: "pipe", stderr: "pipe" })
          .stdout.toString();
      expect(run("")).not.toContain("preloaded");
      expect(run("0")).toBe("preloaded\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
