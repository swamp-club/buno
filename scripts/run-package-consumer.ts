#!/usr/bin/env bun
/**
 * Package consumer check (`bun run test:package`): buno as a user gets it
 * from the registry, i.e. the `bun pm pack` tarball installed into a fresh
 * project outside the repo (scripts/lib/pack.ts).
 *
 * 1. Pack and install: the consumer depends only on `"@swamp-club/buno": "file:./<tgz>"`
 *    and its node_modules must hold exactly `@swamp-club/buno` (zero runtime
 *    dependencies).
 * 2. Tarball contents (`tar -tzf`; bsdtar on Windows 11 and macOS): every
 *    entry is package.json, README.md, LICENSE or under src/; the entry
 *    points and src/types/deno.d.ts are present; tests, scripts,
 *    conformance, CI and repo config are not.
 * 3. The packed package.json: no dependencies of any kind, exactly the
 *    expected `exports` keys, `./types` a types-only condition, the bin.
 * 4. Resolution: `@swamp-club/buno`, `@swamp-club/buno/polyfill`,
 *    `@swamp-club/buno/imports`, `@swamp-club/buno/imports/api` and
 *    `@swamp-club/buno/package.json` resolve into
 *    node_modules/@swamp-club/buno; `@swamp-club/buno/types` (types only)
 *    and a deep `@swamp-club/buno/src/deno.ts` do not resolve, and importing
 *    `@swamp-club/buno/types` at runtime fails.
 * 5. Runtime: `import { Deno, isBuno, bunoVersion } from "@swamp-club/buno"`
 *    leaves `globalThis.Deno` alone; `import "@swamp-club/buno/polyfill"`
 *    and `bun --preload @swamp-club/buno/polyfill` install it.
 * 6. TypeScript: typescript and @types/bun at the versions in buno's
 *    bun.lock, and the tsconfig `bun init -y` writes (Bun 1.4.5; comments
 *    removed), each variant in its own directory with `tsc --noEmit -p`:
 *      types-array       "types": ["bun", "@swamp-club/buno/types"]
 *      reference         `/// <reference types="@swamp-club/buno/types" />` only
 *      polyfill-only     `import "@swamp-club/buno/polyfill"` only (its reference path)
 *      nodenext          module/moduleResolution NodeNext
 *      explicit-import   `import { Deno } from "@swamp-club/buno"`, no global Deno type
 *      no-skip-lib-check types-array with skipLibCheck: false, so
 *                        src/types/deno.d.ts is checked against @types/bun
 *    Each file has `// @ts-expect-error` lines (a member Deno lacks,
 *    `new Request(url, { client })`: Deno 2.9.8 types `client` on fetch's
 *    overload, not on RequestInit) that fail the run if the types were `any`.
 *    buno ships .ts sources, so each variant also checks buno's own source
 *    under the consumer's settings (noImplicitOverride included).
 * 7. Compile: `bun build --compile` of a program importing
 *    `@swamp-club/buno/polyfill` from the installed package reports
 *    `Deno.build.standalone === true` (and false when run from source).
 *
 * Needs the npm registry (or a warm Bun cache) for typescript and
 * @types/bun. Usage:
 *   bun scripts/run-package-consumer.ts [--keep]
 *   --keep  keep the temporary directory (its path is printed)
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeBestEffort } from "./lib/fs_retry.ts";
import { outputTail, packAndInstall, resolveFrom, spawnText } from "./lib/pack.ts";

const repo = resolve(import.meta.dir, "..");
const keep = process.argv.includes("--keep");
const isWindows = process.platform === "win32";
const repoPkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string };

const problems: string[] = [];
function check(name: string, ok: boolean, detail?: string): boolean {
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `\n       ${detail.split("\n").join("\n       ")}` : ""}`,
  );
  if (!ok) problems.push(detail ? `${name}: ${detail}` : name);
  return ok;
}
function section(title: string): void {
  console.log(`\n== ${title}`);
}
const lastJson = (s: string): unknown => {
  try {
    return JSON.parse(s.trim().split("\n").at(-1) ?? "");
  } catch {
    return undefined;
  }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The `exports` keys a consumer may rely on; anything else is a breaking change. */
const EXPORTS = [".", "./polyfill", "./types", "./imports", "./imports/api", "./package.json"];
const REQUIRED_ENTRIES = [
  "package/package.json",
  "package/README.md",
  "package/LICENSE",
  "package/src/index.ts",
  "package/src/polyfill.ts",
  "package/src/imports.ts",
  "package/src/imports/mod.ts",
  "package/src/cli.ts",
  "package/src/types/deno.d.ts",
];
const allowedEntry = (e: string) =>
  e === "package/package.json" || e === "package/README.md" || e === "package/LICENSE" || e.startsWith("package/src/");
/** Named explicitly so a regression says what leaked. */
const DENIED = [
  "package/test/",
  "package/scripts/",
  "package/conformance/",
  "package/.github/",
  "package/.cache/",
  "package/node_modules/",
  "package/CLAUDE.md",
  "package/tsconfig.json",
  "package/bun.lock",
  "package/.gitignore",
];

/** `bun init -y` on Bun 1.4.5 (comments removed). */
const BUN_INIT_TSCONFIG = {
  compilerOptions: {
    lib: ["ESNext"],
    target: "ESNext",
    module: "Preserve",
    moduleDetection: "force",
    jsx: "react-jsx",
    allowJs: true,
    types: ["bun"],
    moduleResolution: "bundler",
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    noFallthroughCasesInSwitch: true,
    noUncheckedIndexedAccess: true,
    noImplicitOverride: true,
    noUnusedLocals: false,
    noUnusedParameters: false,
    noPropertyAccessFromIndexSignature: false,
  },
};

/** typescript and @types/bun at the versions buno itself is checked with. */
function lockedVersion(name: string): string {
  const lock = readFileSync(join(repo, "bun.lock"), "utf8");
  const m = lock.match(new RegExp(`"${name.replace("/", "\\/")}@(\\d[^"]*)"`));
  if (!m) throw new Error(`no ${name} version in bun.lock`);
  return m[1]!;
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), "buno-package-")));
const project = join(temp, "consumer");
const run = (cmd: string[], cwd = project, env: Record<string, string | undefined> = {}) => spawnText(cmd, cwd, env);

// 1. Pack and install ------------------------------------------------------------------
section("pack and install (bun pm pack tarball)");
const tarball = await packAndInstall({ repo, project, check, run: (cmd, cwd) => run(cmd, cwd) });
if (tarball) {
  await contents(tarball);
  packedPackageJson();
  await resolution();
  await runtime();
  await typescript();
  await compiled();
}

// 2. Tarball contents ------------------------------------------------------------------
async function contents(tgz: string): Promise<void> {
  section("tarball contents");
  const list = await run(["tar", "-tzf", tgz]);
  if (!check("tar -tzf", list.code === 0, outputTail(list))) return;
  const entries = list.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.endsWith("/"));
  console.log(`     ${entries.length} entries`);
  const missing = REQUIRED_ENTRIES.filter((e) => !entries.includes(e));
  check(`required entries present (${REQUIRED_ENTRIES.length})`, missing.length === 0, `missing: ${missing.join(", ")}`);
  const outside = entries.filter((e) => !allowedEntry(e));
  check("every entry is package.json, README.md, LICENSE or under src/", outside.length === 0, outside.join("\n"));
  const leaked = entries.filter((e) => DENIED.some((d) => (d.endsWith("/") ? e.startsWith(d) : e === d)));
  check(`no tests, scripts, conformance, CI or repo config`, leaked.length === 0, leaked.join("\n"));
}

// 3. Packed package.json ---------------------------------------------------------------
function packedPackageJson(): void {
  section("packed package.json");
  const pkg = JSON.parse(readFileSync(join(project, "node_modules", "@swamp-club", "buno", "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const depFields = ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]
    .filter((f) => pkg[f] !== undefined && Object.keys(pkg[f] as object).length > 0);
  check("no dependencies, peer, optional or bundled dependencies", depFields.length === 0, depFields.join(", "));
  const exportsMap = (pkg.exports ?? {}) as Record<string, unknown>;
  check(
    `exports keys: ${Object.keys(exportsMap).join(" ")}`,
    same([...Object.keys(exportsMap)].sort(), [...EXPORTS].sort()),
    `want ${EXPORTS.join(" ")}`,
  );
  check(
    `exports["./types"] is types-only: ${JSON.stringify(exportsMap["./types"])}`,
    same(exportsMap["./types"], { types: "./src/types/deno.d.ts" }),
  );
  check(`version ${pkg.version} matches the repo`, pkg.version === repoPkg.version);
  check(`bin.buno: ${JSON.stringify((pkg.bin as Record<string, string> | undefined)?.buno)}`, (pkg.bin as Record<string, string> | undefined)?.buno === "./src/cli.ts");
}

// 4. Resolution ------------------------------------------------------------------------
async function resolution(): Promise<void> {
  section("resolution");
  const want: [string, string][] = [
    ["@swamp-club/buno", "node_modules/@swamp-club/buno/src/index.ts"],
    ["@swamp-club/buno/polyfill", "node_modules/@swamp-club/buno/src/polyfill.ts"],
    ["@swamp-club/buno/imports", "node_modules/@swamp-club/buno/src/imports.ts"],
    ["@swamp-club/buno/imports/api", "node_modules/@swamp-club/buno/src/imports/mod.ts"],
    ["@swamp-club/buno/package.json", "node_modules/@swamp-club/buno/package.json"],
  ];
  for (const [spec, path] of want) {
    const got = resolveFrom(project, spec);
    check(`${spec} → ${got}`, got === path);
  }
  for (const spec of ["@swamp-club/buno/types", "@swamp-club/buno/src/deno.ts"]) {
    const got = resolveFrom(project, spec);
    check(`${spec} does not resolve at runtime (${got.split("\n")[0]})`, got.startsWith("error:"));
  }
  writeFileSync(
    join(project, "types_runtime.ts"),
    `try {\n  await import("@swamp-club/buno/types");\n  console.log("loaded");\n} catch {\n  console.log("failed");\n}\n`,
  );
  const r = await run([process.execPath, "--no-install", "types_runtime.ts"]);
  check("import(\"@swamp-club/buno/types\") fails at runtime (types only)", r.stdout.trim() === "failed", outputTail(r));
}

// 5. Runtime ---------------------------------------------------------------------------
async function runtime(): Promise<void> {
  section("runtime");
  writeFileSync(join(project, "hello.txt"), "hello from the consumer\n");
  writeFileSync(
    join(project, "explicit.ts"),
    [
      `import { Deno, installDenoGlobal, isBuno, bunoVersion } from "@swamp-club/buno";`,
      `console.log(JSON.stringify({`,
      `  isBuno,`,
      `  bunoVersion,`,
      `  cwd: Deno.cwd(),`,
      `  text: await Deno.readTextFile("hello.txt"),`,
      `  install: typeof installDenoGlobal,`,
      `  global: typeof (globalThis as { Deno?: unknown }).Deno,`,
      `}));`,
    ].join("\n"),
  );
  const explicit = await run([process.execPath, "--no-install", "explicit.ts"]);
  check(
    `import { Deno } from "@swamp-club/buno": isBuno, bunoVersion ${repoPkg.version}, globalThis.Deno untouched`,
    same(lastJson(explicit.stdout), {
      isBuno: true,
      bunoVersion: repoPkg.version,
      cwd: project,
      text: "hello from the consumer\n",
      install: "function",
      global: "undefined",
    }),
    outputTail(explicit),
  );
  writeFileSync(
    join(project, "polyfill.ts"),
    `import "@swamp-club/buno/polyfill";\nconsole.log(JSON.stringify({ readTextFile: typeof Deno.readTextFile, text: await Deno.readTextFile("hello.txt") }));\n`,
  );
  const polyfill = await run([process.execPath, "--no-install", "polyfill.ts"]);
  check(
    `import "@swamp-club/buno/polyfill" installs globalThis.Deno`,
    same(lastJson(polyfill.stdout), { readTextFile: "function", text: "hello from the consumer\n" }),
    outputTail(polyfill),
  );
  writeFileSync(join(project, "main.ts"), `console.log(JSON.stringify({ deno: typeof Deno.version.deno, args: Deno.args }));\n`);
  const preloaded = await run([process.execPath, "--no-install", "--preload", "@swamp-club/buno/polyfill", "main.ts", "a", "b c"]);
  check(
    "bun --preload @swamp-club/buno/polyfill main.ts a 'b c'",
    same(lastJson(preloaded.stdout), { deno: "string", args: ["a", "b c"] }),
    outputTail(preloaded),
  );
}

// 6. TypeScript ------------------------------------------------------------------------
async function typescript(): Promise<void> {
  section("TypeScript (bun init tsconfig)");
  const ts = lockedVersion("typescript");
  const bunTypes = lockedVersion("@types/bun");
  const add = await run([process.execPath, "add", "--no-progress", "-d", `typescript@${ts}`, `@types/bun@${bunTypes}`]);
  if (!check(`bun add -d typescript@${ts} @types/bun@${bunTypes}`, add.code === 0, outputTail(add))) return;

  /** Lines every global-Deno variant shares: real types, the fetch overload, and expected errors. */
  const globalUse = [
    `const text: string = await Deno.readTextFile("hello.txt");`,
    `const file: Deno.FsFile = await Deno.open("hello.txt");`,
    `file.close();`,
    `const client: Deno.HttpClient = Deno.createHttpClient({});`,
    `await fetch("http://127.0.0.1:9/", { client }).catch(() => undefined);`,
    `// @ts-expect-error Deno 2.9.8 types \`client\` on fetch's overload, not on RequestInit`,
    `new Request("http://127.0.0.1:9/", { client });`,
    `// @ts-expect-error not a Deno member: the types are real, not any`,
    `Deno.notAMember();`,
    `const pid: number = Deno.pid;`,
    `export { pid, text };`,
  ];
  const variants: { name: string; options?: Record<string, unknown>; source: string[] }[] = [
    {
      name: "types-array",
      options: { types: ["bun", "@swamp-club/buno/types"] },
      source: [`import type { InstallOptions } from "@swamp-club/buno";`, `export const opts: InstallOptions = {};`, ...globalUse],
    },
    { name: "reference", source: [`/// <reference types="@swamp-club/buno/types" />`, ...globalUse] },
    { name: "polyfill-only", source: [`import "@swamp-club/buno/polyfill";`, ...globalUse] },
    {
      name: "nodenext",
      options: { module: "NodeNext", moduleResolution: "NodeNext" },
      source: [`import "@swamp-club/buno/polyfill";`, `import type { InstallOptions } from "@swamp-club/buno";`, `export const opts: InstallOptions = {};`, ...globalUse],
    },
    {
      name: "explicit-import",
      source: [
        `import { Deno, type DenoNamespace, type InstallOptions } from "@swamp-club/buno";`,
        `export const ns: DenoNamespace = Deno;`,
        `export const opts: InstallOptions = {};`,
        `export const text: string = await Deno.readTextFile("hello.txt");`,
        `// @ts-expect-error no global Deno type without @swamp-club/buno/types or @swamp-club/buno/polyfill`,
        `globalThis.Deno;`,
      ],
    },
    {
      name: "no-skip-lib-check",
      options: { types: ["bun", "@swamp-club/buno/types"], skipLibCheck: false },
      source: globalUse,
    },
  ];
  const tsc = join(project, "node_modules", "typescript", "bin", "tsc");
  for (const v of variants) {
    const dir = join(project, `tsc-${v.name}`);
    mkdirSync(dir, { recursive: true });
    const config = { compilerOptions: { ...BUN_INIT_TSCONFIG.compilerOptions, ...v.options }, include: ["*.ts"] };
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config, null, 2));
    writeFileSync(join(dir, "main.ts"), v.source.join("\n") + "\n");
    const r = await run([process.execPath, tsc, "--noEmit", "-p", dir]);
    check(`tsc --noEmit (${v.name})`, r.code === 0, outputTail(r, 4000));
  }
}

// 7. Compile ---------------------------------------------------------------------------
async function compiled(): Promise<void> {
  section("bun build --compile with @swamp-club/buno/polyfill from the package");
  writeFileSync(
    join(project, "standalone.ts"),
    `import "@swamp-club/buno/polyfill";\nconsole.log(JSON.stringify({ standalone: Deno.build.standalone, deno: typeof Deno.version.deno }));\n`,
  );
  const exe = join(project, `standalone${isWindows ? ".exe" : ""}`);
  const build = await run([process.execPath, "build", "--compile", "standalone.ts", "--outfile", exe]);
  if (!check("bun build --compile standalone.ts", build.code === 0 && existsSync(exe), outputTail(build))) return;
  const compiledRun = await run([exe]);
  check(
    "compiled: Deno.build.standalone === true",
    same(lastJson(compiledRun.stdout), { standalone: true, deno: "string" }),
    outputTail(compiledRun),
  );
  const source = await run([process.execPath, "--no-install", "standalone.ts"]);
  check(
    "from source: Deno.build.standalone === false",
    same(lastJson(source.stdout), { standalone: false, deno: "string" }),
    outputTail(source),
  );
}

// Summary ------------------------------------------------------------------------------
// The verdict is printed before the temp dir goes: step 7 has just run a
// compiled .exe, which Windows keeps locked for a while after it exits, so
// the cleanup retries and can only warn, never change the exit code.
section("summary");
const failed = problems.length > 0;
if (failed) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`- ${p.split("\n")[0]}`);
}
console.log(`package-consumer: ${failed ? "FAILED" : "OK"}`);
if (keep) console.log(`kept ${temp}`);
else removeBestEffort(temp);
process.exit(failed ? 1 : 0);
