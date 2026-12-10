#!/usr/bin/env bun
/**
 * The `buno` command line.
 *
 *   buno sync [options]               deno.json → package.json / bunfig.toml / tsconfig.json
 *   buno prepare <entry...> [options] install an extension's npm:/jsr: packages into a cache dir
 *
 * Nothing here is loaded by `@swamp-club/buno` or `@swamp-club/buno/polyfill`.
 */

import { relative } from "node:path";
import { parseArgs } from "node:util";
import { prepareExtensionDeps } from "./imports/install.ts";
import { lineDiff, syncProject } from "./imports/sync.ts";

const USAGE = `Usage: buno <command> [options]

Commands:
  sync       Sync deno.json / deno.jsonc into package.json, bunfig.toml and tsconfig.json
  prepare    Install an extension's npm:/jsr: packages into a version-isolated cache

Run "buno <command> --help" for a command's options.`;

const SYNC_USAGE = `Usage: buno sync [options]

Translates the root and workspace deno.json / deno.jsonc into:
  bunfig.toml     [install.scopes] "@jsr" = "https://npm.jsr.io" (other content kept)
  package.json    dependencies from npm:/jsr: imports, workspaces, "<member>": "workspace:*"

Options:
  --root <dir>       Where deno.json discovery starts (default: the working directory)
  --config <path>    An explicit deno.json / deno.jsonc
  --members          Also write each workspace member's package.json (name, version, type, exports)
  --tsconfig         Also write tsconfig.json compilerOptions.paths and jsx
  --scan <entry>     Add the inline npm:/jsr: imports of <entry>'s module graph (repeatable)
  --install          Run bun install after writing
  --check            Write nothing; exit 1 listing the files that are out of date (for CI)
  --dry-run          Write nothing; print what would change
  -h, --help         Show this help`;

const PREPARE_USAGE = `Usage: buno prepare <entry...> --cache-dir <dir> [options]

Scans the entries' local module graph for npm:/jsr: imports (and the deno.json
import-map entries they use), installs each version under its own alias in
<dir>, and writes <dir>/buno-aliases.json for the @swamp-club/buno/imports plugin
(BUNO_IMPORTS_CACHE_DIR=<dir>).

Options:
  --cache-dir <dir>     The cache directory (required)
  --external <spec>     Skip this specifier (Bun.build rules: exact, its subpaths, or * wildcard; repeatable)
  --root <dir>          Where deno.json discovery starts (default: each entry's directory)
  --config <path>       An explicit deno.json / deno.jsonc
  --no-config           Ignore deno.json / deno.jsonc
  --no-install          Write the manifests without running bun install
  --json                Print the result as JSON
  -h, --help            Show this help`;

type Out = { log: (s: string) => void; error: (s: string) => void };
const consoleOut: Out = { log: (s) => console.log(s), error: (s) => console.error(s) };

async function sync(argv: string[], out: Out): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string" },
      config: { type: "string" },
      members: { type: "boolean" },
      tsconfig: { type: "boolean" },
      scan: { type: "string", multiple: true },
      install: { type: "boolean" },
      check: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    out.log(SYNC_USAGE);
    return 0;
  }
  const result = await syncProject({
    root: values.root,
    config: values.config,
    members: values.members,
    tsconfig: values.tsconfig,
    scan: values.scan,
    install: values.install,
    check: values.check,
    dryRun: values["dry-run"],
  });
  for (const w of result.warnings) out.error(`warning: ${w}`);
  const rel = (p: string) => relative(process.cwd(), p) || p;
  if (values.check) {
    if (result.changed.length === 0) {
      out.log("buno sync --check: up to date");
      return 0;
    }
    out.error(`buno sync --check: ${result.changed.length} file(s) out of date:`);
    for (const p of result.changed) out.error(`  ${rel(p)}`);
    out.error('Run "buno sync" to update them.');
    return 1;
  }
  if (values["dry-run"]) {
    if (result.changed.length === 0) out.log("buno sync: up to date");
    for (const f of result.files) {
      if (!f.changed) continue;
      out.log(`${f.before === undefined ? "would create" : "would update"} ${rel(f.path)}:`);
      out.log(lineDiff(f.before, f.after));
    }
    return 0;
  }
  if (result.changed.length === 0) out.log("buno sync: up to date");
  for (const f of result.files) {
    if (f.changed) out.log(`${f.before === undefined ? "created" : "updated"} ${rel(f.path)}`);
  }
  if (result.installed) out.log("bun install: done");
  return 0;
}

async function prepare(argv: string[], out: Out): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "cache-dir": { type: "string" },
      external: { type: "string", multiple: true },
      root: { type: "string" },
      config: { type: "string" },
      "no-config": { type: "boolean" },
      "no-install": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  });
  if (values.help) {
    out.log(PREPARE_USAGE);
    return 0;
  }
  const cacheDir = values["cache-dir"];
  if (!cacheDir || positionals.length === 0) {
    out.error(PREPARE_USAGE);
    return 2;
  }
  const result = await prepareExtensionDeps(positionals, {
    cacheDir,
    external: values.external,
    root: values.root,
    config: values["no-config"] ? false : values.config,
    install: !values["no-install"],
  });
  if (values.json) out.log(JSON.stringify(result, null, 2));
  else {
    for (const s of result.specifiers) out.log(`${s} → ${result.aliases[s]}`);
    for (const r of result.remote) out.log(`${r} (remote, not installed)`);
    if (result.installed) out.log(`installed into ${result.cacheDir}`);
    else if (values["no-install"]) out.log(`wrote the manifests in ${result.cacheDir} (bun install not run)`);
    else out.log(`${result.cacheDir} is up to date`);
  }
  return 0;
}

/** Runs the CLI with `argv` (without the executable and script); resolves to the exit code. */
export async function main(argv: string[], out: Out = consoleOut): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "sync":
        return await sync(rest, out);
      case "prepare":
        return await prepare(rest, out);
      case undefined:
      case "help":
      case "-h":
      case "--help":
        out.log(USAGE);
        return command === undefined ? 2 : 0;
      default:
        out.error(`buno: unknown command "${command}"\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    out.error(`buno ${command}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
