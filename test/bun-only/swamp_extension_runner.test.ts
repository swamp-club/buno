/**
 * Unit and end-to-end offline tests for `scripts/run-swamp-extension.ts` and
 * `scripts/lib/swamp-extension-runner.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as zod from "zod";
import { installDenoGlobal, uninstallDenoGlobal } from "../../src/index.ts";
import {
  activePulledRoot,
  bundleAndLoadExtensions,
  type DiscoveredEntry,
  discoverFromManifest,
  discoverFromPath,
  type DiscoveryProblem,
  hasEntryExport,
  type HelperModule,
  isRegistrySpecifier,
  type LoadedEntry,
  MethodRunError,
  parseKeyValuePairs,
  parseZodSpecifier,
  prepareEntryDeps,
  resolveExtensionFile,
  runModelMethod,
  sensitiveFieldPaths,
  validateContract,
} from "../../scripts/lib/swamp-extension-runner.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const CLI = join(REPO, "scripts", "run-swamp-extension.ts");

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `buno-swamp-ext-${prefix}-`));
  roots.push(dir);
  return dir;
}

/** Writes `files` (relative path → contents) under `root`. */
function writeTree(root: string, files: Record<string, string>): string {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, "utf8");
  }
  return root;
}

/** A minimal valid model module. */
function modelSource(type: string, methods = "run", extra = ""): string {
  const defs = methods
    .split(",")
    .map((m) => `    ${m}: { description: "${m}", arguments: z.object({}), execute: async (_a: unknown, ctx: any) => ({ method: "${m}", repoDir: ctx.repoDir }) },`)
    .join("\n");
  return [
    'import { z } from "npm:zod@4";',
    extra,
    "export const model = {",
    `  type: "${type}",`,
    '  version: "2026.12.10.1",',
    "  globalArguments: z.object({}),",
    "  methods: {",
    defs,
    "  },",
    "};",
    "",
  ].join("\n");
}

const GREETER = `import { z } from "npm:zod@4.6.7";

const GlobalArgs = z.object({
  prefix: z.string().default("hi"),
  count: z.number().default(1),
});

const SayArgs = z.object({
  who: z.string().min(1),
  loud: z.boolean().default(false),
});

export const model = {
  type: "@test/demo/greeter",
  version: "2026.12.10.1",
  globalArguments: GlobalArgs,
  resources: {
    greeting: { schema: z.object({ text: z.string(), count: z.number() }), lifetime: "infinite", garbageCollection: 5 },
  },
  files: {
    log: { contentType: "text/plain", lifetime: "infinite", garbageCollection: 5 },
  },
  methods: {
    say: {
      description: "Greets someone",
      arguments: SayArgs,
      async execute(args: z.infer<typeof SayArgs>, ctx: any) {
        const banner = await Deno.readTextFile(ctx.extensionFile("greeting.txt"));
        const base = \`\${ctx.globalArgs.prefix} \${args.who} (\${Deno.build.os}) — \${banner}\`;
        const text = args.loud ? base.toUpperCase() : base;
        ctx.logger.info("greeted", { who: args.who });
        const writer = ctx.createFileWriter("log", "out.log");
        await writer.writeLine(text);
        await writer.finalize();
        await ctx.writeResource("greeting", args.who, { text, count: ctx.globalArgs.count });
        return { text };
      },
    },
  },
};
`;

function makeTempExt(): string {
  return writeTree(tempDir("demo"), {
    "manifest.yaml": [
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
    "greeting.txt": "Hello from extensionFile",
    "models/greeter.ts": GREETER,
    "reports/summary.ts": [
      "export const report = {",
      '  name: "@test/demo/summary",',
      '  description: "Summary",',
      '  scope: "method",',
      "  async execute() {",
      '    return { markdown: "# Summary\\nOK", json: {} };',
      "  },",
      "};",
      "",
    ].join("\n"),
  });
}

/** A model exercising the method context: definition, signal, readResource, file writers, deletion. */
const CONTEXT_MODEL = `import { z } from "npm:zod@4";

const Entry = z.object({ n: z.number() });

export const model = {
  type: "@test/ctx",
  version: "2026.12.10.1",
  globalArguments: z.object({}),
  resources: { entry: { schema: Entry, lifetime: "infinite", garbageCollection: 10 } },
  files: {
    shot: { contentType: "image/png", lifetime: "infinite", garbageCollection: 10 },
    log: { contentType: "text/plain", lifetime: "infinite", garbageCollection: 10 },
  },
  methods: {
    probe: {
      description: "Reports invocation fields",
      arguments: z.object({}),
      async execute(_a: unknown, ctx: any) {
        const before = await ctx.readResource("state");
        await ctx.writeResource("entry", "state", { n: 1 });
        const after = await ctx.readResource("state");
        return {
          definitionName: ctx.definition.name,
          definitionId: ctx.definition.id,
          modelId: ctx.modelId,
          methodName: ctx.methodName,
          aborted: ctx.signal.aborted,
          before,
          after,
        };
      },
    },
    files: {
      description: "Writes binary and streamed files",
      arguments: z.object({}),
      async execute(_a: unknown, ctx: any) {
        const bin = ctx.createFileWriter("shot", "shot.png");
        const binHandle = await bin.writeAll(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
        const lines = ctx.createFileWriter("log", "run.log");
        await lines.writeLine("one");
        await lines.writeLine("two");
        const lineHandle = await lines.finalize();
        let refused = false;
        try { await lines.writeLine("three"); } catch { refused = true; }
        return { dataHandles: [binHandle, lineHandle], refused };
      },
    },
    deletes: {
      description: "Deletes versions",
      arguments: z.object({}),
      async execute(_a: unknown, ctx: any) {
        const repo = ctx.dataRepository;
        const read = async (v?: number) => {
          const bytes = await repo.getContent(ctx.modelType, ctx.modelId, "x", v);
          return bytes ? JSON.parse(new TextDecoder().decode(bytes)).n : null;
        };
        for (const n of [1, 2, 3]) await ctx.writeResource("entry", "x", { n });
        await repo.delete(ctx.modelType, ctx.modelId, "x", 3);
        const afterVersioned = { latest: await read(), v3: await read(3), v2: await read(2), viaFind: (await repo.findByName(ctx.modelType, ctx.modelId, "x"))?.version };
        await repo.delete(ctx.modelType, ctx.modelId, "x");
        const afterAll = { latest: await read(), v1: await read(1), v2: await read(2), resource: await ctx.readResource("x") };
        // Deleted version numbers are never given to new content.
        const rewritten = (await ctx.writeResource("entry", "x", { n: 4 })).version;
        return { afterVersioned, afterAll, rewritten };
      },
    },
  },
};
`;

const SECRET_TOKEN = "tok-SECRET-1234";
const SECRET_BLOB = "blob-SECRET-5678";
const SECRET_ENV = "env-SECRET-9012";
/** Escaped in JSON text, as logged props are. */
const SECRET_QUOTED = 'quo"ted\\SECRET-3456';
const SENSITIVE_MODEL = `import { z } from "npm:zod@4";

export const model = {
  type: "@test/secret",
  version: "2026.12.10.1",
  globalArguments: z.object({}),
  resources: {
    creds: {
      schema: z.object({ user: z.string(), token: z.string().meta({ sensitive: true }) }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
    blob: { schema: z.object({ key: z.string() }), sensitiveOutput: true, lifetime: "infinite", garbageCollection: 5 },
    env: { schema: z.record(z.string(), z.string().meta({ sensitive: true })), lifetime: "infinite", garbageCollection: 5 },
  },
  methods: {
    leak: {
      description: "Writes and echoes secrets",
      arguments: z.object({}),
      async execute(_a: unknown, ctx: any) {
        const creds = await ctx.writeResource("creds", "main", { user: "alice", token: "${SECRET_TOKEN}" });
        const blob = await ctx.writeResource("blob", "b", { key: "${SECRET_BLOB}" });
        const env = await ctx.writeResource("env", "e", { API_KEY: "${SECRET_ENV}", OTHER: ${JSON.stringify(SECRET_QUOTED)} });
        const back = await ctx.readResource("main");
        const backBlob = await ctx.readResource("b");
        const backEnv = await ctx.readResource("e");
        ctx.logger.info("token is " + back.token);
        ctx.logger.info("env", { other: backEnv.OTHER });
        return {
          dataHandles: [creds, blob, env],
          roundTrip: back.token === "${SECRET_TOKEN}" && backBlob.key === "${SECRET_BLOB}" &&
            backEnv.API_KEY === "${SECRET_ENV}" && backEnv.OTHER === ${JSON.stringify(SECRET_QUOTED)},
          echoed: back.token,
          keyed: { [back.token]: "as a key" },
        };
      },
    },
  },
};
`;
const SECRET_FORMS = [SECRET_TOKEN, SECRET_BLOB, SECRET_ENV, SECRET_QUOTED, JSON.stringify(SECRET_QUOTED).slice(1, -1)];

/** Prints on stdout during import and execution, through every common path. */
const NOISY_MODEL = `import { z } from "npm:zod@4";
console.log("noise at import");
export const model = {
  type: "@test/noisy",
  version: "2026.12.10.1",
  globalArguments: z.object({}),
  methods: {
    shout: {
      description: "Prints",
      arguments: z.object({ n: z.number().min(1) }),
      async execute(args: { n: number }) {
        console.log("noise in execute");
        console.info({ also: "noise" });
        console.count("count noise");
        process.stdout.write("raw stdout noise\\n");
        Deno.stdout.writeSync(new TextEncoder().encode("deno stdout noise\\n"));
        await Deno.stdout.write(new TextEncoder().encode("deno async noise\\n"));
        return { n: args.n };
      },
    },
    boom: {
      description: "Throws",
      arguments: z.object({}),
      async execute() {
        throw new Error("kaboom");
      },
    },
  },
};
`;

let work = "";
let cacheDir = "";
beforeAll(() => {
  work = tempDir("work");
  cacheDir = join(work, "cache");
  (globalThis as Record<string, unknown>).__swamp_zod = zod;
  installDenoGlobal();
});
afterAll(() => {
  uninstallDenoGlobal();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

let outCounter = 0;
async function load(entries: DiscoveredEntry[], selfContained = false) {
  return await bundleAndLoadExtensions(entries, {
    cacheDir,
    outDir: join(work, `out${outCounter++}`),
    selfContained,
  });
}

async function loadOne(dir: string, file: string, source: string): Promise<LoadedEntry> {
  const path = writeTree(dir, { [file]: source });
  const res = await load(discoverFromPath(join(path, file)));
  expect(res.failures).toEqual([]);
  return res.loaded[0]!;
}

function runCli(args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CLI, ...args, "--cache-dir", cacheDir], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

describe("swamp-extension-runner helpers", () => {
  test("parseZodSpecifier recognises host-compatible roots, subpaths, and other majors", () => {
    expect(parseZodSpecifier("zod")).toMatchObject({ subpath: "", hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@4.6.7")).toMatchObject({ major: 4, subpath: "", hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@^4.1")).toMatchObject({ major: 4, hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@4/v4/core")).toMatchObject({ major: 4, subpath: "/v4/core", hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@3")).toMatchObject({ major: 3, hostCompatible: false });
    expect(parseZodSpecifier("npm:zod@~3.24.0")).toMatchObject({ major: 3, hostCompatible: false });
    // Ranges are judged by what they admit, not by the first number they name.
    expect(parseZodSpecifier("npm:zod@<4")).toMatchObject({ hostCompatible: false });
    expect(parseZodSpecifier("npm:zod@>=3.25.0")).toMatchObject({ hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@^3 || ^4")).toMatchObject({ hostCompatible: true });
    expect(parseZodSpecifier("npm:zod@4.0.0-beta.1")).toMatchObject({ hostCompatible: true });
    expect(parseZodSpecifier("npm:zod-to-json-schema")).toBeUndefined();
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

  test("validateContract accepts valid exports of every kind", () => {
    const method = { description: "d", arguments: zod.z.object({}), execute: () => ({}) };
    const modelMod = { model: { type: "@a/b", version: "2026.12.10.1", methods: { run: method } } };
    expect(validateContract("model", modelMod).exportedType).toBe("@a/b");
    expect(validateContract("auto", modelMod).kind).toBe("model");

    // Types are compared as Swamp normalizes them: `::` and `.` separate segments.
    expect(validateContract("model", { model: { ...modelMod.model, type: "aws::ec2::instance" } }).exportedType).toBe(
      "aws::ec2::instance",
    );
    expect(() => validateContract("model", { model: { ...modelMod.model, type: "single" } })).toThrow(/two segments/);

    const behaviorMod = { behavior: { type: "@a/beh", version: "2026.12.10.1", methods: { go: method } } };
    expect(validateContract("model", behaviorMod).exportKey).toBe("behavior");

    const typed = { name: "n", description: "d" };
    expect(validateContract("vault", { vault: { type: "@a/v", ...typed, createProvider: () => ({}) } }).exportedType).toBe("@a/v");
    expect(validateContract("datastore", { datastore: { type: "@a/d", ...typed, createProvider: () => ({}) } }).kind).toBe("datastore");
    expect(validateContract("webhook", { webhook: { type: "@a/w", ...typed, createHandler: () => ({}) } }).kind).toBe("webhook");
    const report = { name: "@a/r", description: "d", scope: "model", execute: () => "ok" };
    expect(validateContract("report", { report }).exportedType).toBe("@a/r");
  });

  test("hasEntryExport tells an entry module from a helper module, as Swamp's loader does", () => {
    expect(hasEntryExport("model", { model: {} })).toBe(true);
    expect(hasEntryExport("model", { behavior: {} })).toBe(true);
    expect(hasEntryExport("model", { extension: {} })).toBe(true);
    expect(hasEntryExport("auto", { vault: {} })).toBe(true);
    expect(hasEntryExport("vault", { vault: {} })).toBe(true);
    // A malformed entry is still an entry, for validateContract to reject.
    expect(hasEntryExport("auto", { model: "not an object" })).toBe(true);
    // Helpers only: @svendowideit/wikipedia's models/wikipedia_http.ts, @magistr/fleet-probe's top-level names.
    expect(hasEntryExport("auto", { expandHome: () => "", fnv1a: () => 0, normalizeUrl: () => "" })).toBe(false);
    expect(hasEntryExport("auto", { description: "d", methods: {}, type: "@a/b", typeVersion: "1" })).toBe(false);
    expect(hasEntryExport("auto", {})).toBe(false);
    expect(hasEntryExport("model", { vault: {} })).toBe(false);
    // A helper function that shares a kind's name is not that kind's export.
    expect(hasEntryExport("auto", { report: () => "", extension: () => "" })).toBe(false);
  });

  test("validateContract rejects exports missing required members", () => {
    const method = { description: "d", arguments: zod.z.object({}), execute: () => ({}) };
    const model = (methods: unknown) => ({ model: { type: "@a/b", version: "2026.12.10.1", methods } });
    expect(() => validateContract("model", {})).toThrow(/Expected export model\/behavior\/extension/);
    // An empty methods record is valid, as in Swamp's UserModelSchema; a missing one is not.
    expect(validateContract("model", model({})).methods).toEqual([]);
    expect(() => validateContract("model", model(undefined))).toThrow(/methods must be an object/);
    expect(() => validateContract("model", model({ run: {} }))).toThrow(/run.*execute is not a function/s);
    expect(() => validateContract("model", model({ run: { ...method, arguments: undefined } }))).toThrow(/arguments is not a zod schema/);
    expect(() => validateContract("model", model({ run: { ...method, description: undefined } }))).toThrow(/missing \.description/);
    expect(() => validateContract("model", { model: { type: "@a/b", version: "1.0", methods: { run: method } } })).toThrow(/CalVer/);
    expect(() =>
      validateContract("model", {
        model: { type: "@a/b", version: "2026.12.10.1", methods: { run: method } },
        behavior: { type: "@a/c", methods: {} },
      })
    ).toThrow(/both `model` and `behavior`/);
    const typed = { type: "@a/w", name: "n", description: "d" };
    expect(() => validateContract("webhook", { webhook: typed })).toThrow(/createHandler is not a function/);
    expect(() => validateContract("vault", { vault: { ...typed, type: "@a/v" } })).toThrow(/createProvider is not a function/);
    expect(() =>
      validateContract("report", { report: { name: "@a/r", description: "d", scope: "global", execute: () => "" } })
    ).toThrow(/scope "global" must be one of method\|model\|workflow/);
  });

  test("validateContract recognises model augmentation modules (export const extension)", () => {
    const method = { description: "d", arguments: zod.z.object({}), execute: () => ({}) };
    const ok = validateContract("model", { extension: { type: "@a/b", methods: [{ extra: method }, { more: method }] } });
    expect(ok).toMatchObject({ exportKey: "extension", augmentation: true, exportedType: "@a/b", methods: ["extra", "more"] });
    expect(() => validateContract("model", { extension: { type: "@a/b", methods: { extra: method } } })).toThrow(
      /methods must be an array/,
    );
    expect(() => validateContract("model", { extension: { type: "@a/b", methods: [{ extra: {} }] } })).toThrow(
      /methods\[0\]: method "extra"/,
    );
    expect(() => validateContract("model", { extension: { type: "@a/b", methods: [{ x: method }, { x: method }] } })).toThrow(
      /defined more than once/,
    );
  });

  test("resolveExtensionFile returns a path synchronously and refuses escapes", () => {
    const dir = writeTree(tempDir("assets"), { "a.txt": "A", "sub/b.txt": "B" });
    expect(resolveExtensionFile(dir, "a.txt")).toBe(join(dir, "a.txt"));
    expect(resolveExtensionFile(dir, "sub/b.txt")).toBe(join(dir, "sub", "b.txt"));
    expect(() => resolveExtensionFile(dir, "../a.txt")).toThrow(/Unsafe relative path/);
    expect(() => resolveExtensionFile(dir, "sub/../../x")).toThrow(/Unsafe relative path/);
    expect(() => resolveExtensionFile(dir, join(dir, "a.txt"))).toThrow(/Unsafe relative path/);
    expect(() => resolveExtensionFile(dir, "missing.txt")).toThrow(/Extension file not found/);
    expect(() => resolveExtensionFile(undefined, "a.txt")).toThrow(/manifest/);
  });

  test("sensitiveFieldPaths finds fields marked sensitive through wrappers and nesting", () => {
    const z = zod.z;
    const schema = z.object({
      user: z.string(),
      token: z.string().meta({ sensitive: true }),
      maybe: z.string().meta({ sensitive: true }).optional(),
      nested: z.object({ key: z.string().meta({ sensitive: true }), plain: z.string() }),
      list: z.array(z.object({ pw: z.string().meta({ sensitive: true }) })),
    });
    expect(sensitiveFieldPaths(schema)).toEqual([["token"], ["maybe"], ["nested", "key"], ["list"]]);
    expect(sensitiveFieldPaths(z.object({ a: z.string() }).meta({ sensitive: true }))).toEqual([]);
    // At the root, each union option's and intersection side's fields count.
    const secret = z.string().meta({ sensitive: true });
    expect(
      sensitiveFieldPaths(
        z.discriminatedUnion("k", [z.object({ k: z.literal("a"), token: secret }), z.object({ k: z.literal("b"), key: secret })]),
      ),
    ).toEqual([["token"], ["key"]]);
    expect(sensitiveFieldPaths(z.object({ a: z.string() }).and(z.object({ token: secret })))).toEqual([["token"]]);
    // Below the root, a sensitive catchall or tuple rest protects its whole field.
    expect(sensitiveFieldPaths(z.object({ env: z.object({ a: z.string() }).catchall(secret) }))).toEqual([["env"]]);
    expect(sensitiveFieldPaths(z.object({ t: z.tuple([z.string()], secret) }))).toEqual([["t"]]);
    expect(sensitiveFieldPaths(z.object({ open: z.object({ a: z.string() }).passthrough() }))).toEqual([]);
  });
});

describe("discovery", () => {
  test("manifest entries resolve in a source checkout (extensions/<kind>/) and a pulled archive", () => {
    // @swamp/git's source layout: manifest at the root, code under extensions/models/.
    const checkout = writeTree(tempDir("checkout"), {
      "git/manifest.yaml": "name: '@swamp/git'\nversion: 2026.12.10.1\nmodels:\n  - git.ts\n",
      "git/extensions/models/git.ts": modelSource("@swamp/git"),
    });
    const fromCheckout = discoverFromManifest(join(checkout, "git", "manifest.yaml"));
    expect(fromCheckout.map((e) => e.entryPath)).toEqual([join(checkout, "git", "extensions", "models", "git.ts")]);
    expect(fromCheckout[0]!.filesDir).toBe(join(checkout, "git"));

    const repo = writeTree(tempDir("pulled"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      ".swamp/pulled-extensions/@swamp/git/manifest.yaml": "name: '@swamp/git'\nversion: 2026.12.10.1\nmodels:\n  - git.ts\n",
      ".swamp/pulled-extensions/@swamp/git/models/git.ts": modelSource("@swamp/git"),
      ".swamp/pulled-extensions/@swamp/git/files/asset.txt": "x",
    });
    const fromPulled = discoverFromPath(repo);
    const pulledDir = join(repo, ".swamp", "pulled-extensions", "@swamp", "git");
    expect(fromPulled.map((e) => e.entryPath)).toEqual([join(pulledDir, "models", "git.ts")]);
    expect(fromPulled[0]!.filesDir).toBe(join(pulledDir, "files"));
    expect(fromPulled[0]!.repoDir).toBe(repo);
  });

  test("behaviors are discovered from manifests and extension directories; models: wins over behaviors:", () => {
    const behaviorOnly = writeTree(tempDir("beh"), {
      "manifest.yaml": "name: '@t/beh'\nversion: 2026.12.10.1\nbehaviors:\n  - b.ts\n",
      "extensions/behaviors/b.ts": modelSource("@t/beh").replace("export const model", "export const behavior"),
    });
    const b = discoverFromPath(behaviorOnly);
    expect(b.map((e) => [e.kind, e.entryPath])).toEqual([["model", join(behaviorOnly, "extensions", "behaviors", "b.ts")]]);

    const mixed = writeTree(tempDir("mixed"), {
      "manifest.yaml": "name: '@t/mixed'\nversion: 2026.12.10.1\nmodels:\n  - m.ts\nbehaviors:\n  - b.ts\n",
      "extensions/models/m.ts": modelSource("@t/m"),
    });
    expect(discoverFromPath(mixed).map((e) => e.entryPath)).toEqual([join(mixed, "extensions", "models", "m.ts")]);

    const repo = writeTree(tempDir("behrepo"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      "extensions/models/m.ts": modelSource("@t/m"),
      "extensions/models/helper.ts": "export const util = 1;\n",
      "extensions/behaviors/b.ts": modelSource("@t/b").replace("export const model", "export const behavior"),
    });
    const found = discoverFromPath(repo).map((e) => e.entryPath).sort();
    expect(found).toEqual([join(repo, "extensions", "behaviors", "b.ts"), join(repo, "extensions", "models", "m.ts")]);
  });

  test("an installed manifest that cannot be resolved is skipped and reported, not fatal", () => {
    const repo = writeTree(tempDir("badpulled"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      ".swamp/pulled-extensions/@t/good/manifest.yaml": "name: '@t/good'\nversion: 2026.12.10.1\nmodels:\n  - g.ts\n",
      ".swamp/pulled-extensions/@t/good/models/g.ts": modelSource("@t/good"),
      ".swamp/pulled-extensions/@t/broken/manifest.yaml": "name: '@t/broken'\nversion: 2026.12.10.1\nmodels:\n  - gone.ts\n",
    });
    expect(() => discoverFromPath(repo)).toThrow(/Missing model file "gone.ts"/);
    const problems: DiscoveryProblem[] = [];
    expect(discoverFromPath(repo, problems).map((e) => e.extensionName)).toEqual(["@t/good"]);
    expect(problems.map((p) => [p.manifestPath, p.error])).toEqual([
      [join(repo, ".swamp", "pulled-extensions", "@t", "broken", "manifest.yaml"), expect.stringContaining("gone.ts")],
    ]);
  });

  test("manifest-declared files without their kind's export are skipped as helper modules, as in Swamp", () => {
    const repo = writeTree(tempDir("helpers"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      ".swamp/pulled-extensions/@t/wiki/manifest.yaml":
        "name: '@t/wiki'\nversion: 2026.12.10.1\nmodels:\n  - wiki.ts\n  - wiki_http.ts\nbehaviors:\n  - ignored.ts\nvaults:\n  - v.ts\n  - v_util.ts\n",
      ".swamp/pulled-extensions/@t/wiki/models/wiki.ts": modelSource("@t/wiki", "run", 'import { fnv1a } from "./wiki_http.ts";'),
      ".swamp/pulled-extensions/@t/wiki/models/wiki_http.ts": "export function fnv1a(s: string) { return s.length; }\n",
      ".swamp/pulled-extensions/@t/wiki/vaults/v.ts": "export const vault = {};\n",
      // Only the vault export counts in a vault file.
      ".swamp/pulled-extensions/@t/wiki/vaults/v_util.ts": "export const model = {};\n",
      ".swamp/pulled-extensions/@t/beh/manifest.yaml": "name: '@t/beh'\nversion: 2026.12.10.1\nbehaviors:\n  - b.ts\n",
      ".swamp/pulled-extensions/@t/beh/models/b.ts": modelSource("@t/beh").replace("export const model", "export const behavior"),
      ".swamp/pulled-extensions/@t/only-helpers/manifest.yaml": "name: '@t/only-helpers'\nversion: 2026.12.10.1\nmodels:\n  - h.ts\n",
      ".swamp/pulled-extensions/@t/only-helpers/models/h.ts": "export const spec = {};\nexport function import_issue() {}\n",
      "extensions/models/local_helper.ts": "export const util = 1;\n",
    });
    const pulled = join(repo, ".swamp", "pulled-extensions");
    const helpers: HelperModule[] = [];
    const found = discoverFromPath(repo, undefined, helpers);
    expect(found.map((e) => [e.extensionName, e.kind, e.entryPath])).toEqual([
      ["@t/beh", "model", join(pulled, "@t", "beh", "models", "b.ts")],
      ["@t/wiki", "model", join(pulled, "@t", "wiki", "models", "wiki.ts")],
      ["@t/wiki", "vault", join(pulled, "@t", "wiki", "vaults", "v.ts")],
    ]);
    expect(helpers.map((h) => [h.kind, h.file]).sort()).toEqual([
      ["model", join(pulled, "@t", "only-helpers", "models", "h.ts")],
      ["model", join(pulled, "@t", "wiki", "models", "wiki_http.ts")],
      ["model", join(repo, "extensions", "models", "local_helper.ts")],
      ["vault", join(pulled, "@t", "wiki", "vaults", "v_util.ts")],
    ].sort());
    // An extension made only of helper modules has no entries.
    expect(discoverFromManifest(join(pulled, "@t", "only-helpers", "manifest.yaml"))).toEqual([]);
    // A file named as the target is always an entry.
    expect(discoverFromPath(join(pulled, "@t", "wiki", "models", "wiki_http.ts")).length).toBe(1);
  });

  test("managed-config repos discover installed extensions next to local ones", () => {
    const pulled = (root: string) => ({
      [`${root}/@t/installed/manifest.yaml`]: "name: '@t/installed'\nversion: 2026.12.10.1\nmodels:\n  - i.ts\n",
      [`${root}/@t/installed/models/i.ts`]: modelSource("@t/installed"),
    });
    const managed = writeTree(tempDir("managed"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\ndatastore:\n  managedConfig: true\n",
      "extensions/models/local.ts": modelSource("@t/local"),
      ...pulled(".swamp/config/pulled-extensions"),
    });
    expect(activePulledRoot(managed)).toBe(join(managed, ".swamp", "config", "pulled-extensions"));
    const m = discoverFromPath(managed);
    expect(m.map((e) => e.extensionName).sort()).toEqual(["@t/installed", managed.split(/[\\/]/).pop()!].sort());
    expect(new Set(m.map((e) => e.repoDir))).toEqual(new Set([managed]));

    const standard = writeTree(tempDir("standard"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      "extensions/models/local.ts": modelSource("@t/local"),
      ...pulled(".swamp/pulled-extensions"),
    });
    expect(discoverFromPath(standard).length).toBe(2);
  });
});

describe("bundling", () => {
  test("host Zod is injected by resolution: default/named/star imports, subpaths, and import-like strings", async () => {
    const dir = tempDir("zod");
    const entry = await loadOne(
      dir,
      "zodimports.ts",
      [
        'import z from "npm:zod@4";',
        'import { z as named, ZodError } from "npm:zod@4.6.7";',
        'import * as star from "zod";',
        'import * as core from "npm:zod@4/v4/core";',
        "const literal = 'import { z } from \"npm:zod@4\";';",
        "const template = `import * as q from \"zod\";`;",
        "export const model = {",
        '  type: "@test/zod",',
        '  version: "2026.12.10.1",',
        "  globalArguments: z.object({}),",
        "  methods: {",
        "    check: {",
        '      description: "Reports Zod bindings",',
        "      arguments: z.object({}),",
        "      execute: async () => ({",
        "        literal,",
        "        template,",
        "        sameInstance: z === named && star.z === named,",
        "        hostInstance: named === (globalThis as any).__swamp_zod.z,",
        "        zodError: typeof ZodError,",
        "        coreSharesClasses: named.string() instanceof core.$ZodType,",
        "      }),",
        "    },",
        "  },",
        "};",
        "",
      ].join("\n"),
    );
    const run = await runModelMethod(entry, "check");
    expect(run.returnValue).toEqual({
      literal: 'import { z } from "npm:zod@4";',
      template: 'import * as q from "zod";',
      sameInstance: true,
      hostInstance: true,
      zodError: "function",
      coreSharesClasses: true,
    });
  });

  test("a module that re-exports all of a Zod subpath loads (mppx's zod.js)", async () => {
    const dir = writeTree(tempDir("zodstar"), {
      "zod.js": `import { z } from "zod/mini";\nexport * from "zod/mini";\nexport const amount = () => z.string();\n`,
      "star.ts": modelSource("@test/zodstar", "run")
        .replace('import { z } from "npm:zod@4";', 'import { z } from "npm:zod@4";\nimport * as core from "zod/v4/core";\nimport * as mini from "./zod.js";')
        .replace(
          'execute: async (_a: unknown, ctx: any) => ({ method: "run", repoDir: ctx.repoDir })',
          'execute: async () => ({ parsed: mini.z.string().parse("a"), amount: mini.amount().parse("b"), core: mini.string() instanceof core.$ZodType })',
        ),
    });
    const res = await load(discoverFromPath(join(dir, "star.ts")));
    expect(res.failures).toEqual([]);
    expect((await runModelMethod(res.loaded[0]!, "run")).returnValue).toEqual({ parsed: "a", amount: "b", core: true });
  });

  test("a Zod 3 import is reported explicitly as a bundle failure", async () => {
    const dir = writeTree(tempDir("zod3"), { "v3.ts": modelSource("@test/v3").replace('"npm:zod@4"', '"npm:zod@3.24.0"') });
    const res = await load(discoverFromPath(join(dir, "v3.ts")));
    expect(res.loaded).toEqual([]);
    expect(res.failures[0]!.stage).toBe("bundle");
    expect(res.failures[0]!.error).toContain('Unsupported Zod import "npm:zod@3.24.0"');
  });

  test("an import map entry pointing bare zod at Zod 3 is rejected, not given host Zod 4", async () => {
    const dir = writeTree(tempDir("zod3map"), {
      "deno.json": JSON.stringify({ imports: { zod: "npm:zod@3.23.8" } }),
      "v3.ts": modelSource("@test/v3map").replace('"npm:zod@4"', '"zod"'),
    });
    const res = await load(discoverFromPath(join(dir, "v3.ts")));
    expect(res.loaded).toEqual([]);
    expect(res.specifiers).toEqual([]);
    expect(res.failures[0]!.stage).toBe("bundle");
    expect(res.failures[0]!.error).toContain('Unsupported Zod import "zod" (mapped to "npm:zod@3.23.8") (Zod 3)');
  });

  test("an import map alias of Zod 4 gets host Zod (root and subpath) and is not installed", async () => {
    const dir = writeTree(tempDir("zodalias"), {
      "deno.json": JSON.stringify({ imports: { z: "npm:zod@4" } }),
    });
    const path = writeTree(dir, {
      "alias.ts": modelSource("@test/alias", "run")
        .replace('import { z } from "npm:zod@4";', 'import { z } from "z";\nimport * as core from "z/v4/core";')
        .replace(
          'execute: async (_a: unknown, ctx: any) => ({ method: "run", repoDir: ctx.repoDir })',
          "execute: async () => ({ host: z === (globalThis as any).__swamp_zod.z, core: z.string() instanceof core.$ZodType })",
        ),
    });
    const res = await load(discoverFromPath(join(path, "alias.ts")));
    expect(res.failures).toEqual([]);
    expect(res.specifiers).toEqual([]);
    const run = await runModelMethod(res.loaded[0]!, "run");
    expect(run.returnValue).toEqual({ host: true, core: true });
  });

  test("an inline npm:/zod specifier (slash form) gets host Zod and is not installed", async () => {
    const path = writeTree(tempDir("zodslash"), {
      "slash.ts": modelSource("@test/slash", "run")
        .replace('"npm:zod@4"', '"npm:/zod@4"')
        .replace(
          'execute: async (_a: unknown, ctx: any) => ({ method: "run", repoDir: ctx.repoDir })',
          "execute: async () => ({ host: z === (globalThis as any).__swamp_zod.z })",
        ),
    });
    const res = await load(discoverFromPath(join(path, "slash.ts")));
    expect(res.failures).toEqual([]);
    expect(res.specifiers).toEqual([]);
    expect((await runModelMethod(res.loaded[0]!, "run")).returnValue).toEqual({ host: true });
  });

  test("an import map entry pointing zod at a local module is followed", async () => {
    const dir = writeTree(tempDir("zodshim"), {
      "deno.json": JSON.stringify({ imports: { zod: "./shim.ts" } }),
      "shim.ts": 'export * from "npm:zod@4";\nexport const shimmed = true;\n',
    });
    const entry = await loadOne(
      dir,
      "shimmed.ts",
      modelSource("@test/shim", "run")
        .replace('import { z } from "npm:zod@4";', 'import { z, shimmed } from "zod";')
        .replace(
          'execute: async (_a: unknown, ctx: any) => ({ method: "run", repoDir: ctx.repoDir })',
          "execute: async () => ({ shimmed, host: z === (globalThis as any).__swamp_zod.z })",
        ),
    );
    const run = await runModelMethod(entry, "run");
    expect(run.returnValue).toEqual({ shimmed: true, host: true });
  });

  test("http(s) modules are fetched while preparing; bundling then needs no network", async () => {
    const hits: string[] = [];
    const ts = { "content-type": "application/typescript" };
    const bodies: Record<string, string> = {
      "/lib/mod.ts": 'export { word } from "./word.ts";\n',
      "/lib/word.ts": 'export const word = "remote";\n',
    };
    const served = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        hits.push(path);
        const body = bodies[path];
        return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { headers: ts });
      },
    });
    const origin = served.url.origin;
    const dir = writeTree(tempDir("remote"), {
      "remote.ts": [
        'import { z } from "npm:zod@4";',
        `import { word } from "${origin}/lib/mod.ts";`,
        "export const model = {",
        '  type: "@test/remote",',
        '  version: "2026.12.10.1",',
        "  globalArguments: z.object({}),",
        '  methods: { run: { description: "run", arguments: z.object({}), execute: async () => ({ word }) } },',
        "};",
        "",
      ].join("\n"),
    });
    const remoteCacheDir = join(work, "remote-cache");
    const entries = discoverFromPath(join(dir, "remote.ts"));
    try {
      const { depsOf } = await prepareEntryDeps(entries, { cacheDir, remoteCacheDir });
      expect(depsOf[0]).not.toBeInstanceOf(Error);
      expect(hits.sort()).toEqual(["/lib/mod.ts", "/lib/word.ts"]);
    } finally {
      await served.stop(true);
    }
    // The server is gone: the build and load run from the cache alone.
    const res = await bundleAndLoadExtensions(entries, { cacheDir, remoteCacheDir, outDir: join(work, `out${outCounter++}`) });
    expect(res.failures).toEqual([]);
    expect((await runModelMethod(res.loaded[0]!, "run")).returnValue).toEqual({ word: "remote" });
    expect(hits).toHaveLength(2);
  });

  test("a remote module that cannot be fetched fails its entry's dependency preparation", async () => {
    const served = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("gone", { status: 404 }) });
    const dir = writeTree(tempDir("remote404"), {
      "gone.ts": modelSource("@test/gone", "run", `import "${served.url.origin}/missing.ts";`),
    });
    try {
      const res = await bundleAndLoadExtensions(discoverFromPath(join(dir, "gone.ts")), {
        cacheDir,
        remoteCacheDir: join(work, "remote-cache-404"),
        outDir: join(work, `out${outCounter++}`),
      });
      expect(res.loaded).toEqual([]);
      expect(res.failures).toHaveLength(1);
      expect(res.failures[0]!.error).toMatch(/^dependency preparation failed: .*missing\.ts/);
    } finally {
      await served.stop(true);
    }
  });

  test("companion assets emitted by Bun.build are written beside the bundle", async () => {
    const dir = writeTree(tempDir("asset"), { "payload.txt": "bundled asset body" });
    const entry = await loadOne(
      dir,
      "assetmodel.ts",
      modelSource("@test/asset", "run", 'import payload from "./payload.txt" with { type: "file" };').replace(
        'execute: async (_a: unknown, ctx: any) => ({ method: "run", repoDir: ctx.repoDir })',
        "execute: async () => ({ body: await Bun.file(new URL(payload, import.meta.url)).text() })",
      ),
    );
    const run = await runModelMethod(entry, "run");
    expect(run.returnValue).toEqual({ body: "bundled asset body" });
  });

  test("an entry that does not parse fails alone; the others still load", async () => {
    const dir = writeTree(tempDir("unparsable"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      "extensions/models/good.ts": modelSource("@t/good"),
      "extensions/models/bad.ts": "export const model = { type: '@t/bad', methods: { run: { execute: () => ({ ok: 1 } } } };\n",
    });
    const res = await load(discoverFromPath(dir));
    expect(res.loaded.map((l) => l.exportedType)).toEqual(["@t/good"]);
    expect(res.failures.map((f) => [f.stage, f.label])).toEqual([["bundle", expect.stringContaining("bad.ts")]]);
    expect(res.failures[0]!.error).toContain("bad.ts");
  });

  test("augmentation modules load and merge into their base model", async () => {
    const dir = writeTree(tempDir("aug"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      "extensions/models/base.ts": modelSource("@t/base", "run"),
      "extensions/models/more.ts": [
        'import { z } from "npm:zod@4";',
        "export const extension = {",
        '  type: "@T/Base",',
        '  methods: [{ extra: { description: "x", arguments: z.object({}), execute: async () => ({ extra: true }) } }],',
        "};",
        "",
      ].join("\n"),
      "extensions/models/bad.ts": 'export const extension = { type: "@t/base", methods: [{ broken: {} }] };\n',
    });
    const res = await load(discoverFromPath(dir));
    expect(res.failures.map((f) => f.label)).toEqual([expect.stringContaining("bad.ts")]);
    expect(res.failures[0]!.error).toContain('method "broken"');
    const base = res.loaded.find((l) => !l.augmentation)!;
    const aug = res.loaded.find((l) => l.augmentation)!;
    expect(base.methods).toEqual(["run", "extra"]);
    expect(aug.mergedInto).toBe(base.relLabel);
    expect((await runModelMethod(base, "extra")).returnValue).toEqual({ extra: true });
  });
});

describe("method execution", () => {
  test("discovers, bundles, loads, validates, and executes a local extension", async () => {
    const extDir = makeTempExt();
    const fromManifest = discoverFromManifest(join(extDir, "manifest.yaml"));
    expect(fromManifest.map((e) => e.kind)).toEqual(["model", "report"]);

    const fromDir = discoverFromPath(extDir);
    expect(fromDir.length).toBe(2);

    const fromSingleFile = discoverFromPath(join(extDir, "models", "greeter.ts"));
    expect(fromSingleFile.length).toBe(1);
    expect(fromSingleFile[0]!.kind).toBe("auto");
    expect(fromSingleFile[0]!.filesDir).toBe(extDir);

    const res = await load(fromDir);
    expect(res.failures).toEqual([]);
    expect(res.loaded.length).toBe(2);
    expect(res.specifiers).toEqual([]); // zod was supplied by the host

    const greeter = res.loaded.find((l) => l.exportedType === "@test/demo/greeter")!;
    const run = await runModelMethod(greeter, "say", {
      globalArgs: { prefix: "howdy", count: 3 },
      inputs: { who: "bun", loud: true },
    });

    expect(run.resources.length).toBe(1);
    expect(run.resources[0]!.specName).toBe("greeting");
    expect(run.resources[0]!.version).toBe(1);
    expect(run.resources[0]!.data).toEqual({
      text: `HOWDY BUN (${Deno.build.os.toUpperCase()}) — HELLO FROM EXTENSIONFILE`,
      count: 3,
    });
    expect(run.files.length).toBe(1);
    expect(run.files[0]!.content).toContain("HOWDY BUN");
    expect(run.logs.some((l) => l.includes("greeted"))).toBe(true);
    expect(run.dataHandles.map((h) => [h.kind, typeof h.version])).toEqual([["file", "number"], ["resource", "number"]]);

    // Invalid method args fail Zod validation at the inputs stage.
    const err = await runModelMethod(greeter, "say", { inputs: { who: "" } }).catch((e) => e);
    expect(err).toBeInstanceOf(MethodRunError);
    expect((err as MethodRunError).stage).toBe("inputs");
    const gErr = await runModelMethod(greeter, "say", { globalArgs: { count: "x" }, inputs: { who: "a" } }).catch((e) => e);
    expect((gErr as MethodRunError).stage).toBe("global-arguments");
  });

  test("ctx.repoDir is the selected model's owning repository", async () => {
    const repo = writeTree(tempDir("owner"), {
      ".swamp.yaml": "swampVersion: 20261210.0.0\n",
      "extensions/models/local.ts": modelSource("@t/local"),
      ".swamp/pulled-extensions/@t/installed/manifest.yaml": "name: '@t/installed'\nversion: 2026.12.10.1\nmodels:\n  - i.ts\n",
      ".swamp/pulled-extensions/@t/installed/models/i.ts": modelSource("@t/installed"),
    });
    const other = writeTree(tempDir("other"), {
      "manifest.yaml": "name: '@t/other'\nversion: 2026.12.10.1\nmodels:\n  - o.ts\n",
      "models/o.ts": modelSource("@t/other"),
    });
    const res = await load([...discoverFromPath(repo), ...discoverFromPath(other)]);
    expect(res.failures).toEqual([]);
    const repoDirOf = async (type: string) =>
      ((await runModelMethod(res.loaded.find((l) => l.exportedType === type)!, "run")).returnValue as { repoDir: string })
        .repoDir;
    expect(await repoDirOf("@t/local")).toBe(repo);
    expect(await repoDirOf("@t/installed")).toBe(repo);
    expect(await repoDirOf("@t/other")).toBe(other);
  });

  test("invocation fields: definition, methodName, signal, and readResource", async () => {
    const entry = await loadOne(tempDir("ctx"), "ctx.ts", CONTEXT_MODEL);
    const run = await runModelMethod(entry, "probe", { definitionName: "my-def" });
    const rv = run.returnValue as Record<string, unknown>;
    expect(rv).toMatchObject({ definitionName: "my-def", methodName: "probe", aborted: false, before: null, after: { n: 1 } });
    expect(rv.definitionId).toBe(rv.modelId as string);
    expect(run.definition.name).toBe("my-def");
  });

  test("file writers: writeAll and finalize return versioned handles", async () => {
    const entry = await loadOne(tempDir("files"), "ctx.ts", CONTEXT_MODEL);
    const run = await runModelMethod(entry, "files");
    expect((run.returnValue as { refused: boolean }).refused).toBe(true);
    expect(run.dataHandles.length).toBe(2);
    for (const h of run.dataHandles) {
      expect(h).not.toBeNull();
      expect(h.kind).toBe("file");
      expect(h.version).toBe(1);
    }
    expect(JSON.parse(JSON.stringify(run.dataHandles)).includes(null)).toBe(false);
    expect(run.files.map((f) => [f.name, f.binary, f.size, f.content])).toEqual([
      ["shot.png", true, 7, undefined],
      ["run.log", false, 8, "one\ntwo\n"],
    ]);
  });

  test("deleting keeps latest and numbered reads consistent", async () => {
    const entry = await loadOne(tempDir("del"), "ctx.ts", CONTEXT_MODEL);
    const run = await runModelMethod(entry, "deletes");
    expect(run.returnValue).toEqual({
      afterVersioned: { latest: 2, v3: null, v2: 2, viaFind: 2 },
      afterAll: { latest: null, v1: null, v2: null, resource: null },
      rewritten: 4,
    });
  });

  test("sensitive resource values never reach the result, but readResource sees cleartext", async () => {
    const entry = await loadOne(tempDir("secret"), "secret.ts", SENSITIVE_MODEL);
    const run = await runModelMethod(entry, "leak");
    const text = JSON.stringify(run);
    for (const secret of SECRET_FORMS) expect(text).not.toContain(secret);
    expect((run.returnValue as { roundTrip: boolean }).roundTrip).toBe(true);
    expect((run.returnValue as { echoed: string }).echoed).toBe("***");
    expect((run.returnValue as { keyed: unknown }).keyed).toEqual({ "***": "as a key" });
    expect(run.resources.map((r) => [r.specName, r.sensitive, r.sensitiveFields])).toEqual([
      ["creds", true, ["token"]],
      ["blob", true, ["key"]],
      ["env", true, ["API_KEY", "OTHER"]],
    ]);
    expect(run.resources[0]!.data.user).toBe("alice");
    expect(String(run.resources[0]!.data.token)).toMatch(/^\$\{\{ vault\.get\('buno-runner', '.+'\) \}\}$/);
    expect(run.dataHandles[0]!.attributes!.token).toBe(run.resources[0]!.data.token);
    expect(run.logs.join("\n")).toContain("token is ***");
  });
});

describe("CLI", () => {
  test("runs a local extension with --run, --global-arg, --input, --trap-deno, and --json", () => {
    const extDir = makeTempExt();
    const { code, stdout, stderr } = runCli([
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
      "--trap-deno",
      "--json",
    ]);
    expect(stderr).not.toContain("deno-trap");
    expect(code).toBe(0);
    const out = JSON.parse(stdout) as {
      ok: boolean;
      loaded: Array<{ exportedType: string }>;
      run: { resources: Array<{ data: { text: string; count: number } }> };
    };
    expect(out.ok).toBe(true);
    expect(out.loaded.map((l) => l.exportedType)).toEqual(["@test/demo/greeter", "@test/demo/summary"]);
    expect(out.run.resources[0]!.data.count).toBe(7);
    expect(out.run.resources[0]!.data.text).toContain("ahoy swamp");
    expect(out.run.resources[0]!.data.text).toContain("Hello from extensionFile");
  });

  test("each version keeps its own secrets, and sensitive numbers are scrubbed", async () => {
    const src = `import { z } from "npm:zod@4";
export const model = {
  type: "@test/versions", version: "2026.12.10.1", globalArguments: z.object({}),
  resources: {
    creds: {
      schema: z.object({ token: z.string().meta({ sensitive: true }), pin: z.number().meta({ sensitive: true }) }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: { go: { description: "d", arguments: z.object({}), async execute(_a: unknown, ctx: any) {
    await ctx.writeResource("creds", "main", { token: "first-secret", pin: 987654 });
    await ctx.writeResource("creds", "main", { token: "second-secret", pin: 123456 });
    const v1 = await ctx.readResource("main", 1);
    ctx.logger.info("pin " + v1.pin);
    return { v1: v1.token === "first-secret" && v1.pin === 987654, pin: v1.pin };
  } } },
};`;
    const entry = await loadOne(tempDir("versions"), "versions.ts", src);
    const run = await runModelMethod(entry, "go");
    expect(run.returnValue).toEqual({ v1: true, pin: "***" });
    expect(run.logs).toEqual(["[info] @test/versions: pin ***"]);
  });

  test("keys that sanitize alike keep their own secrets; the runner's sizes are never scrubbed", async () => {
    const src = `import { z } from "npm:zod@4";
export const model = {
  type: "@test/alike", version: "2026.12.10.1", globalArguments: z.object({}),
  resources: {
    tok: { schema: z.object({ token: z.string(), expiresIn: z.number() }), sensitiveOutput: true, lifetime: "infinite", garbageCollection: 5 },
    rec: { schema: z.record(z.string(), z.string().meta({ sensitive: true })), lifetime: "infinite", garbageCollection: 5 },
  },
  files: { out: { contentType: "text/plain" } },
  methods: { go: { description: "d", arguments: z.object({}), async execute(_a: unknown, ctx: any) {
    await ctx.writeResource("tok", "t", { token: "tok-abcdef", expiresIn: 1200 });
    await ctx.writeResource("rec", "r", { "db/primary": "first-secret", "db-primary": "second-secret" });
    await ctx.createFileWriter("out", "o").writeText("x".repeat(1200));
    const r = await ctx.readResource("r");
    return { first: r["db/primary"] === "first-secret", second: r["db-primary"] === "second-secret" };
  } } },
};`;
    const entry = await loadOne(tempDir("alike"), "alike.ts", src);
    const run = await runModelMethod(entry, "go");
    expect(run.returnValue).toEqual({ first: true, second: true });
    expect(run.files[0]!.size).toBe(1200);
    expect(run.dataHandles.map((h) => h.size)).toContain(1200);
  });

  test("sensitive values stay out of human-readable and --json output", () => {
    const dir = writeTree(tempDir("clisecret"), { "secret.ts": SENSITIVE_MODEL });
    for (const extra of [[], ["--json"]]) {
      const { code, stdout, stderr } = runCli([join(dir, "secret.ts"), "--run", "leak", ...extra]);
      expect(code).toBe(0);
      for (const secret of SECRET_FORMS) expect(stdout + stderr).not.toContain(secret);
    }
  });

  test("--json keeps stdout a single document when extensions print", () => {
    const dir = writeTree(tempDir("noisy"), { "noisy.ts": NOISY_MODEL });
    const { code, stdout, stderr } = runCli([join(dir, "noisy.ts"), "--run", "shout", "--input", "n=2", "--json"]);
    expect(code).toBe(0);
    const out = JSON.parse(stdout) as { ok: boolean; run: { returnValue: { n: number } } };
    expect(out.ok).toBe(true);
    expect(out.run.returnValue).toEqual({ n: 2 });
    for (const noise of ["noise at import", "noise in execute", "count noise: 1", "raw stdout noise", "deno stdout noise", "deno async noise"]) {
      expect(stderr).toContain(noise);
    }
  });

  test("--run --json reports validation, execution, and selection failures as ok:false documents", () => {
    const dir = writeTree(tempDir("fail"), {
      "noisy.ts": NOISY_MODEL,
      "other.ts": modelSource("@test/other", "shout"),
      "broken.ts": "export const model = { type: 'x' };\n",
    });
    const noisy = join(dir, "noisy.ts");

    const inputs = runCli([noisy, "--run", "shout", "--input", "n=0", "--json"]);
    expect(inputs.code).toBe(1);
    const inputsDoc = JSON.parse(inputs.stdout);
    expect(inputsDoc).toMatchObject({ ok: false, error: { stage: "inputs" } });
    expect(Array.isArray(inputsDoc.error.issues)).toBe(true);

    const exec = runCli([noisy, "--run", "boom", "--json"]);
    expect(exec.code).toBe(1);
    expect(JSON.parse(exec.stdout)).toMatchObject({ ok: false, error: { stage: "execute", message: "kaboom" } });

    // Two models with the method plus a broken entry: selection fails, bundle diagnostics survive.
    const select = runCli([noisy, join(dir, "other.ts"), join(dir, "broken.ts"), "--run", "shout", "--json"]);
    expect(select.code).toBe(1);
    const selectDoc = JSON.parse(select.stdout);
    expect(selectDoc).toMatchObject({ ok: false, error: { stage: "select" } });
    expect(selectDoc.failures.length).toBe(1);
    expect(selectDoc.failures[0].label).toContain("broken.ts");
    expect(selectDoc.loaded.length).toBe(2);
  });

  test("skips helper modules a manifest declares and reports them; only helpers means no entrypoints", () => {
    const dir = writeTree(tempDir("cli-helpers"), {
      "wiki/manifest.yaml": "name: '@t/wiki'\nversion: 2026.12.10.1\nmodels:\n  - wiki.ts\n  - wiki_http.ts\n",
      "wiki/models/wiki.ts": modelSource("@t/wiki", "run", 'import { fnv1a } from "./wiki_http.ts";\nvoid fnv1a;'),
      "wiki/models/wiki_http.ts": "export function fnv1a(s: string) { return s.length; }\n",
      "helpers/manifest.yaml": "name: '@t/helpers'\nversion: 2026.12.10.1\nmodels:\n  - h.ts\n",
      "helpers/models/h.ts": "export const spec = {};\n",
    });
    const ok = runCli([join(dir, "wiki"), "--json"]);
    expect(ok.code).toBe(0);
    const okDoc = JSON.parse(ok.stdout);
    expect(okDoc.ok).toBe(true);
    expect(okDoc.failures).toEqual([]);
    expect(okDoc.loaded.map((l: { exportedType: string }) => l.exportedType)).toEqual(["@t/wiki"]);
    expect(okDoc.helperModules).toEqual([{ file: join(dir, "wiki", "models", "wiki_http.ts"), kind: "model" }]);

    const text = runCli([join(dir, "wiki")]);
    expect(text.stdout).toContain(
      `Treating ${join(dir, "wiki", "models", "wiki_http.ts")} as a helper module (no model export, so not a model entry point)`,
    );

    const none = runCli([join(dir, "helpers"), "--json"]);
    expect(none.code).not.toBe(0);
    const noneDoc = JSON.parse(none.stdout);
    expect(noneDoc).toMatchObject({ ok: false, error: { stage: "discover" } });
    expect(noneDoc.error.message).toStartWith("No Swamp extension entrypoints found");
    expect(noneDoc.helperModules.length).toBe(1);
  });
});
