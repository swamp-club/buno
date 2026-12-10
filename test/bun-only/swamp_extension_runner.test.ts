/**
 * Unit and end-to-end offline tests for `scripts/run-swamp-extension.ts` and
 * `scripts/lib/swamp-extension-runner.ts`.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as zod from "zod";
import { installDenoGlobal, uninstallDenoGlobal } from "../../src/index.ts";
import {
  bundleAndLoadExtensions,
  discoverFromManifest,
  discoverFromPath,
  isRegistrySpecifier,
  parseKeyValuePairs,
  rewriteZodImports,
  runModelMethod,
  validateContract,
} from "../../scripts/lib/swamp-extension-runner.ts";

const REPO = resolve(import.meta.dir, "..", "..");

function makeTempExt(): string {
  const dir = mkdtempSync(join(tmpdir(), "buno-swamp-ext-test-"));
  mkdirSync(join(dir, "models"), { recursive: true });
  mkdirSync(join(dir, "reports"), { recursive: true });
  mkdirSync(join(dir, "files"), { recursive: true });

  writeFileSync(
    join(dir, "manifest.yaml"),
    [
      "manifestVersion: 1",
      "name: '@test/demo'",
      "version: 2026.12.10.1",
      "models:",
      "  - greeter.ts",
      "reports:",
      "  - summary.ts",
      "additionalFiles:",
      "  - greeting.txt",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(join(dir, "files", "greeting.txt"), "Hello from extensionFile", "utf8");

  writeFileSync(
    join(dir, "models", "greeter.ts"),
    [
      'import { z } from "npm:zod@4.6.7";',
      "",
      "const GlobalArgs = z.object({",
      '  prefix: z.string().default("hi"),',
      "  count: z.number().default(1),",
      "});",
      "",
      "const SayArgs = z.object({",
      "  who: z.string().min(1),",
      "  loud: z.boolean().default(false),",
      "});",
      "",
      "export const model = {",
      '  type: "@test/demo/greeter",',
      '  version: "2026.12.10.1",',
      "  globalArguments: GlobalArgs,",
      "  methods: {",
      "    say: {",
      "      arguments: SayArgs,",
      "      async execute(args: z.infer<typeof SayArgs>, ctx: any) {",
      '        const banner = await ctx.extensionFile("greeting.txt");',
      "        const base = `${ctx.globalArgs.prefix} ${args.who} (${Deno.build.os}) — ${banner}`;",
      "        const text = args.loud ? base.toUpperCase() : base;",
      '        ctx.logger.info("greeted", { who: args.who });',
      '        const writer = ctx.createFileWriter("log", "out.log");',
      "        await writer.writeLine(text);",
      "        await writer.finalize();",
      '        await ctx.writeResource("greeting", args.who, { text, count: ctx.globalArgs.count });',
      "        return { text };",
      "      },",
      "    },",
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "reports", "summary.ts"),
    [
      "export const report = {",
      '  name: "@test/demo/summary",',
      "  async execute() {",
      '    return "# Summary\\nOK";',
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );

  return dir;
}

describe("swamp-extension-runner helpers", () => {
  test("rewriteZodImports rewrites named and star Zod 4 imports to globalThis.__swamp_zod", () => {
    expect(rewriteZodImports('import { z } from "npm:zod@4.6.7";')).toBe(
      "const { z } = globalThis.__swamp_zod;",
    );
    expect(rewriteZodImports('import { z as zod, ZodError } from "npm:zod@4";')).toBe(
      "const { z: zod, ZodError } = globalThis.__swamp_zod;",
    );
    expect(rewriteZodImports('import * as z from "zod";')).toBe(
      "const z = globalThis.__swamp_zod;",
    );
    // Zod v3 is intentionally not matched by Swamp's v4 rewrite pattern.
    expect(rewriteZodImports('import { z } from "npm:zod@3.24.0";')).toBe(
      'import { z } from "npm:zod@3.24.0";',
    );
  });

  test("isRegistrySpecifier distinguishes registry names from local paths", () => {
    expect(isRegistrySpecifier("@swamp/cve/http2shell")).toBe(true);
    expect(isRegistrySpecifier("@shrug/grafana")).toBe(true);
    expect(isRegistrySpecifier("@zts/aws-ssm")).toBe(true);
    expect(isRegistrySpecifier("./local/ext")).toBe(false);
    expect(isRegistrySpecifier("/abs/path/ext.ts")).toBe(false);
    expect(isRegistrySpecifier("package.json")).toBe(false);
  });

  test("parseKeyValuePairs coerces JSON literals and keeps plain strings", () => {
    expect(
      parseKeyValuePairs([
        "host=localhost",
        "dryRun=true",
        "retries=3",
        'tags=["a","b"]',
        'meta={"k":1}',
        "empty=",
      ]),
    ).toEqual({
      host: "localhost",
      dryRun: true,
      retries: 3,
      tags: ["a", "b"],
      meta: { k: 1 },
      empty: "",
    });
    expect(() => parseKeyValuePairs(["noequals"])).toThrow(/Invalid key=value pair/);
  });

  test("validateContract checks model, vault, datastore, report, and auto", () => {
    const modelMod = { model: { type: "@a/b", methods: { run: {} } } };
    expect(validateContract("model", modelMod).exportedType).toBe("@a/b");
    expect(validateContract("auto", modelMod).kind).toBe("model");

    const behaviorMod = { behavior: { type: "@a/beh", methods: { go: {} } } };
    expect(validateContract("model", behaviorMod).exportKey).toBe("behavior");

    const vaultMod = { vault: { type: "@a/v", createProvider: () => ({}) } };
    expect(validateContract("vault", vaultMod).exportedType).toBe("@a/v");

    const reportMod = { report: { name: "@a/r", execute: () => "ok" } };
    expect(validateContract("report", reportMod).exportedType).toBe("@a/r");

    expect(() => validateContract("model", {})).toThrow(/Expected export model\/behavior/);
    expect(() => validateContract("model", { model: { type: "@a/empty", methods: {} } })).toThrow(/defines no methods/);
  });
});

describe("swamp-extension-runner end-to-end (offline)", () => {
  test("discovers, bundles, loads, validates, and executes a local extension", async () => {
    const extDir = makeTempExt();
    const workDir = mkdtempSync(join(tmpdir(), "buno-swamp-ext-work-"));
    (globalThis as Record<string, unknown>).__swamp_zod = zod;
    installDenoGlobal();
    try {
      const fromManifest = discoverFromManifest(join(extDir, "manifest.yaml"));
      expect(fromManifest.map((e) => e.kind)).toEqual(["model", "report"]);

      const fromDir = discoverFromPath(extDir);
      expect(fromDir.length).toBe(2);

      const fromSingleFile = discoverFromPath(join(extDir, "models", "greeter.ts"));
      expect(fromSingleFile.length).toBe(1);
      expect(fromSingleFile[0]!.kind).toBe("auto");

      const res = await bundleAndLoadExtensions(fromDir, {
        cacheDir: join(workDir, "cache"),
        outDir: join(workDir, "out"),
      });
      expect(res.failures).toEqual([]);
      expect(res.loaded.length).toBe(2);
      expect(res.specifiers).toEqual([]); // zod was kept external!

      const greeter = res.loaded.find((l) => l.exportedType === "@test/demo/greeter")!;
      const run = await runModelMethod(greeter, "say", {
        globalArgs: { prefix: "howdy", count: 3 },
        inputs: { who: "bun", loud: true },
      });

      expect(run.resources.length).toBe(1);
      expect(run.resources[0]!.specName).toBe("greeting");
      expect(run.resources[0]!.data).toEqual({
        text: `HOWDY BUN (${Deno.build.os.toUpperCase()}) — HELLO FROM EXTENSIONFILE`,
        count: 3,
      });
      expect(run.files.length).toBe(1);
      expect(run.files[0]!.content).toContain("HOWDY BUN");
      expect(run.logs.some((l) => l.includes("greeted"))).toBe(true);

      // Invalid method args fail Zod validation cleanly.
      await expect(runModelMethod(greeter, "say", { inputs: { who: "" } })).rejects.toThrow();
    } finally {
      uninstallDenoGlobal();
      rmSync(extDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("CLI runs a local extension with --run, --global-arg, --input, --trap-deno, and --json", () => {
    const extDir = makeTempExt();
    const cacheDir = mkdtempSync(join(tmpdir(), "buno-swamp-cli-cache-"));
    try {
      const proc = Bun.spawnSync(
        [
          process.execPath,
          join(REPO, "scripts", "run-swamp-extension.ts"),
          extDir,
          "--run",
          "say",
          "--global-arg",
          "prefix=ahoy",
          "--global-arg",
          "count=7",
          "--input",
          "who=swamp",
          "--input",
          "loud=false",
          "--cache-dir",
          cacheDir,
          "--trap-deno",
          "--json",
        ],
        { cwd: REPO, stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(proc.stdout.toString()) as {
        ok: boolean;
        loaded: Array<{ exportedType: string }>;
        run: { resources: Array<{ data: { text: string; count: number } }> };
      };
      expect(out.ok).toBe(true);
      expect(out.loaded.map((l) => l.exportedType)).toEqual([
        "@test/demo/greeter",
        "@test/demo/summary",
      ]);
      expect(out.run.resources[0]!.data.count).toBe(7);
      expect(out.run.resources[0]!.data.text).toContain("ahoy swamp");
      expect(out.run.resources[0]!.data.text).toContain("Hello from extensionFile");
    } finally {
      rmSync(extDir, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
