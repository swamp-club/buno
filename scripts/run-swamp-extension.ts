#!/usr/bin/env bun
/**
 * Skeleton Swamp extension runner on Bun + buno.
 *
 * Pulls arbitrary extensions from the Swamp registry (via `swamp extension pull`)
 * or loads them from local paths, bundles their TypeScript sources with
 * `Bun.build()` + `buno/imports/api` (no `deno` binary), validates their Swamp
 * contracts, and optionally executes a model method on Bun.
 *
 * Usage:
 *   bun scripts/run-swamp-extension.ts <target...> [options]
 *
 * Examples:
 *   bun run run:swamp-extension @swamp/cve/http2shell --run scan
 *   bun run run:swamp-extension @shrug/grafana @zts/aws-ssm @webframp/hashicorp-vault
 *   bun run run:swamp-extension ./path/to/extension --type @my/ext/model --run sync --input dryRun=true
 *   bun run run:swamp-extension ./path/to/model.ts --run describe --global-arg name=demo --json
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as zod from "zod";
import { bunoVersion, installDenoGlobal, isBuno } from "../src/index.ts";
import { removeBestEffort } from "./lib/fs_retry.ts";
import {
  bundleAndLoadExtensions,
  bundleEntries,
  describeHelperModule,
  type DiscoveredEntry,
  discoverFromPath,
  type DiscoveryProblem,
  type HelperModule,
  isRegistrySpecifier,
  type LoadedEntry,
  MethodRunError,
  type MethodRunResult,
  normalizeModelType,
  parseKeyValuePairs,
  prepareEntryDeps,
  runModelMethod,
  safeStringify,
} from "./lib/swamp-extension-runner.ts";

// Install buno's global `Deno` namespace and Swamp's shared Zod host instance.
installDenoGlobal();
(globalThis as Record<string, unknown>).__swamp_zod = zod;

const REPO = resolve(import.meta.dir, "..");
const DEFAULT_CACHE_DIR = join(REPO, ".cache", "swamp-extension-runner", "deps");

const USAGE = `Usage: bun scripts/run-swamp-extension.ts <target...> [options]

Bundle, load, validate, and optionally execute arbitrary Swamp extensions on
Bun using buno (no Deno required for bundling or execution).

Targets (one or more):
  @collective/name        Pull from the Swamp registry via \`swamp extension pull\`
  ./path/to/extension     Local extension dir, manifest.yaml, Swamp repo, or .ts file

Options:
  --run, -m <method>      Execute a model/behavior method after loading
  --type <type>           Model type to execute when multiple models are loaded
  --global-arg <k=v>      Model global argument (repeatable; JSON literals coerced)
  --global-args <json>    Model global arguments as a JSON object
  --input <k=v>           Method input argument (repeatable; JSON literals coerced)
  --inputs <json>         Method input arguments as a JSON object
  --self-contained        Bundle Zod inside each extension instead of host Zod injection
  --cache-dir <dir>       Shared npm:/jsr: cache directory (default: .cache/swamp-extension-runner/deps)
  --remote-cache-dir <dir>
                          http(s) module cache directory (default: <cache-dir>/remote)
  --channel <name>        Swamp registry channel for pulls: stable, rc, beta (default: stable)
  --trap-deno             Put a failing \`deno\` trap on PATH during bundling and execution
  --prepare-only          Pull, discover and install dependencies (and fetch http(s) modules), then stop:
                          no bundling or import, so no extension code runs (a later run on the same
                          --cache-dir and --remote-cache-dir is offline)
  --bundle-only           Pull, discover and bundle (into <work-dir>/bundles), then stop: no bundle is
                          imported, so no extension code runs (Bun macros aside); the report lists
                          each entry's bundle in \`built\`
  --work-dir <dir>        Use <dir> as the working directory (pulled repo in <dir>/swamp-repo) and keep it
  --keep                  Keep the temporary working directory and print its path
  --json                  Emit structured JSON output
  -h, --help              Show this help`;

function parseJsonObject(raw: string, flag: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${flag} must be valid JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${flag} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function createDenoTrap(tempDir: string): string {
  const trapDir = join(tempDir, "deno-trap");
  mkdirSync(trapDir, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(
      join(trapDir, "deno.cmd"),
      "@echo off\r\necho deno-trap: Deno must not be invoked by run-swamp-extension 1>&2\r\nexit /b 99\r\n",
    );
  } else {
    const bin = join(trapDir, "deno");
    writeFileSync(bin, '#!/bin/sh\necho "deno-trap: Deno must not be invoked by run-swamp-extension" >&2\nexit 99\n');
    chmodSync(bin, 0o755);
  }
  return trapDir;
}

function pullRegistryExtensions(
  specs: readonly string[],
  scratchRepo: string,
  channel: string,
): void {
  mkdirSync(scratchRepo, { recursive: true });
  // Minimal .swamp.yaml lets `swamp extension pull --repo-dir` work without
  // registering a temporary workspace in the user's global Swamp config.
  writeFileSync(
    join(scratchRepo, ".swamp.yaml"),
    [
      "swampVersion: 20261210.0.0",
      `initializedAt: "${new Date().toISOString()}"`,
      `repoId: ${crypto.randomUUID()}`,
      "tools: []",
      "",
    ].join("\n"),
    "utf8",
  );

  const swampBin = Bun.which("swamp");
  if (!swampBin) {
    throw new Error(
      `Cannot pull registry extension(s) (${specs.join(", ")}): \`swamp\` CLI is not on PATH. ` +
        `Pass a local extension path instead, or install swamp.`,
    );
  }

  for (const spec of specs) {
    const proc = Bun.spawnSync(
      [swampBin, "extension", "pull", spec, "--repo-dir", scratchRepo, "--channel", channel, "-y", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      const detail = `${proc.stderr.toString()}\n${proc.stdout.toString()}`.trim();
      throw new Error(`swamp extension pull ${spec} failed (exit ${proc.exitCode}):\n${detail}`);
    }
  }
}

function selectModelToRun(loaded: readonly LoadedEntry[], typeFilter: string | undefined, method: string): LoadedEntry {
  // An augmentation whose base model is loaded runs through that base model.
  const models = loaded.filter((e) => e.resolvedKind === "model" && e.mergedInto === undefined);
  if (models.length === 0) {
    throw new Error(`--run ${method} requested, but no model/behavior extensions were loaded`);
  }
  if (typeFilter) {
    const exact = models.find((m) => normalizeModelType(m.exportedType) === normalizeModelType(typeFilter));
    if (!exact) {
      throw new Error(
        `No loaded model matches --type "${typeFilter}". Available: ${models.map((m) => m.exportedType).join(", ")}`,
      );
    }
    return exact;
  }
  if (models.length === 1) return models[0]!;
  const withMethod = models.filter((m) => m.methods.includes(method));
  if (withMethod.length === 1) return withMethod[0]!;
  const list = (withMethod.length > 0 ? withMethod : models).map((m) => m.exportedType).join(", ");
  throw new Error(`Multiple models loaded; pass --type <modelType> to choose one (${list})`);
}

/** Where a run stopped, as reported in the `--json` document's `error.stage`. */
type Stage =
  | "arguments"
  | "pull"
  | "discover"
  | "bundle"
  | "select"
  | "global-arguments"
  | "inputs"
  | "execute";

interface ReportError {
  stage: Stage;
  message: string;
  /** Zod issues, for an argument validation failure. */
  issues?: unknown;
  stack?: string;
}

function describeFailure(stage: Stage, err: unknown): ReportError {
  const e = err as { message?: unknown; stack?: unknown; issues?: unknown } | undefined;
  return {
    stage,
    message: String(e?.message ?? err),
    ...(Array.isArray(e?.issues) ? { issues: e.issues } : {}),
    ...(typeof e?.stack === "string" ? { stack: e.stack } : {}),
  };
}

/**
 * In `--json` mode stdout carries only the report. Everything an extension
 * prints while it is imported or run (console.*, process.stdout.write,
 * Deno.stdout) goes to stderr instead; the returned function writes the report
 * to the real stdout and resolves once it is flushed (a pipe takes it in
 * chunks, and `process.exit` drops what is still queued). Not covered: raw
 * `fs.writeSync(1, …)` and subprocesses spawned with inherited stdout.
 */
function reserveStdout(): (text: string) => Promise<void> {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const toStderr = (...args: unknown[]) => console.error(...args);
  for (const name of ["log", "info", "debug", "trace", "dir", "dirxml", "table", "group", "groupCollapsed"] as const) {
    (console as unknown as Record<string, unknown>)[name] = name === "trace"
      ? (...args: unknown[]) => console.error(new Error(args.map(String).join(" ")).stack?.replace(/^Error/, "Trace"))
      : name === "table" || name === "dir" || name === "dirxml"
      ? (data: unknown) => console.error(data)
      : toStderr;
  }
  // Bun's console.count writes to fd 1 itself, past the overrides above.
  const counts = new Map<string, number>();
  console.count = (label: unknown = "default") => {
    const n = (counts.get(String(label)) ?? 0) + 1;
    counts.set(String(label), n);
    console.error(`${String(label)}: ${n}`);
  };
  console.countReset = (label: unknown = "default") => {
    counts.delete(String(label));
  };
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  const denoStdout = Deno.stdout as unknown as Record<string, unknown>;
  const denoStderr = Deno.stderr as unknown as {
    write(p: Uint8Array): Promise<number>;
    writeSync(p: Uint8Array): number;
  };
  denoStdout.write = (p: Uint8Array) => denoStderr.write(p);
  denoStdout.writeSync = (p: Uint8Array) => denoStderr.writeSync(p);
  return (text: string) =>
    new Promise<void>((done) => {
      stdoutWrite(text.endsWith("\n") ? text : `${text}\n`, () => done());
    });
}

async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        run: { type: "string", short: "m" },
        type: { type: "string" },
        "global-arg": { type: "string", multiple: true },
        "global-args": { type: "string" },
        input: { type: "string", multiple: true },
        inputs: { type: "string" },
        "self-contained": { type: "boolean", default: false },
        "cache-dir": { type: "string" },
        "remote-cache-dir": { type: "string" },
        channel: { type: "string", default: "stable" },
        "trap-deno": { type: "boolean", default: false },
        keep: { type: "boolean", default: false },
        "prepare-only": { type: "boolean", default: false },
        "bundle-only": { type: "boolean", default: false },
        "work-dir": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`Error: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }

  const jsonMode = Boolean(values.json);
  const workDir = typeof values["work-dir"] === "string" ? resolve(values["work-dir"]) : undefined;
  const keep = Boolean(values.keep) || workDir !== undefined;
  const prepareOnly = Boolean(values["prepare-only"]);
  const bundleOnly = Boolean(values["bundle-only"]);
  const selfContained = Boolean(values["self-contained"]);
  const trapDeno = Boolean(values["trap-deno"]);
  const cacheDir = resolve(String(values["cache-dir"] ?? DEFAULT_CACHE_DIR));
  const remoteCacheDir = typeof values["remote-cache-dir"] === "string" ? resolve(values["remote-cache-dir"]) : undefined;
  const channel = String(values.channel ?? "stable");
  const runMethod = typeof values.run === "string" ? values.run : undefined;
  const typeFilter = typeof values.type === "string" ? values.type : undefined;

  const writeReport = jsonMode ? reserveStdout() : undefined;
  const log = (msg: string) => {
    if (!jsonMode) console.log(msg);
  };

  // Filled in as the run goes, so a failure at any stage still reports what was collected.
  const report: Record<string, unknown> & { ok: boolean } = {
    ok: false,
    runtime: { bun: Bun.version, isBuno, bunoVersion, deno: Deno.version.deno },
    targets: positionals,
  };
  let stage: Stage = "arguments";
  let bundleFailed = false;
  let tempDir: string | undefined;

  try {
    const globalArgs: Record<string, unknown> = {
      ...(typeof values["global-args"] === "string" ? parseJsonObject(values["global-args"], "--global-args") : {}),
      ...parseKeyValuePairs((values["global-arg"] as string[] | undefined) ?? []),
    };
    const inputs: Record<string, unknown> = {
      ...(typeof values.inputs === "string" ? parseJsonObject(values.inputs, "--inputs") : {}),
      ...parseKeyValuePairs((values.input as string[] | undefined) ?? []),
    };

    if (workDir) mkdirSync(workDir, { recursive: true });
    tempDir = workDir ?? mkdtempSync(join(tmpdir(), "buno-swamp-ext-"));
    const outDir = join(tempDir, "bundles");
    const scratchRepo = join(tempDir, "swamp-repo");

    const registryTargets = positionals.filter((t) => isRegistrySpecifier(t));
    const localTargets = positionals.filter((t) => !isRegistrySpecifier(t));

    log("=== Swamp Extension Runner (Bun + @swamp-club/buno) ===");
    log(`Runtime: Bun ${Bun.version} | isBuno=${isBuno} | bunoVersion=${bunoVersion} | Deno.version.deno=${Deno.version.deno}`);

    const entries: DiscoveredEntry[] = [];
    // Installed or nested manifests that could not be read: reported like bundle failures.
    const skipped: DiscoveryProblem[] = [];
    // Files without their kind's export: skipped as helper modules, as Swamp does.
    const helpers: HelperModule[] = [];
    if (registryTargets.length > 0) {
      stage = "pull";
      log(`Pulling ${registryTargets.length} extension(s) from Swamp registry (${channel}): ${registryTargets.join(", ")}`);
      pullRegistryExtensions(registryTargets, scratchRepo, channel);
      stage = "discover";
      entries.push(...discoverFromPath(scratchRepo, skipped, helpers));
    }
    stage = "discover";
    for (const local of localTargets) {
      entries.push(...discoverFromPath(local, skipped, helpers));
    }
    const discoveryFailures = skipped.map((p) => ({
      label: p.manifestPath,
      extensionName: "",
      entryPath: p.manifestPath,
      stage: "discover",
      error: p.error,
    }));
    report.failures = discoveryFailures;
    const helperModules = [...new Map(helpers.map((h) => [h.file, h])).values()];
    report.helperModules = helperModules;
    for (const h of helperModules) log(describeHelperModule(h));

    if (entries.length === 0) {
      const why = skipped.map((p) => `\n  ${p.manifestPath}: ${p.error}`).join("");
      throw new Error(`No Swamp extension entrypoints found for: ${positionals.join(", ")}${why}`);
    }

    if (prepareOnly) {
      stage = "bundle";
      const { depsOf, prepMs } = await prepareEntryDeps(entries, { cacheDir, remoteCacheDir, selfContained });
      const prepFailures = entries.flatMap((e, i) => {
        const d = depsOf[i];
        return d instanceof Error
          ? [{ label: e.relLabel, extensionName: e.extensionName, entryPath: e.entryPath, stage: "bundle", error: `dependency preparation failed: ${d.message}` }]
          : [];
      });
      const failures = [...discoveryFailures, ...prepFailures];
      Object.assign(report, {
        prepareOnly: true,
        workDir: tempDir,
        prepMs: Math.round(prepMs),
        entries: entries.length,
        specifiers: [...new Set(depsOf.flatMap((d) => (d instanceof Error ? [] : d.specifiers)))].sort(),
        failures,
      });
      report.ok = failures.length === 0;
      if (writeReport) await writeReport(safeStringify(report, 2));
      else log(`\nPrepared ${entries.length} entrypoint(s) in ${tempDir} (${failures.length} failed).`);
      return report.ok ? 0 : 1;
    }

    // Activate deno trap only after `swamp extension pull` finishes (in case the
    // swamp CLI itself is separate from Bun bundling/execution).
    stage = "bundle";
    const origPath = process.env.PATH ?? "";
    let bundleEnv: Record<string, string | undefined> | undefined;
    if (trapDeno) {
      const trapDir = createDenoTrap(tempDir);
      const trappedPath = `${trapDir}${delimiter}${origPath}`;
      process.env.PATH = trappedPath;
      bundleEnv = { PATH: trappedPath };
      log(`Deno trap active: ${trapDir}`);
    }

    if (bundleOnly) {
      const result = await bundleEntries(entries, { cacheDir, remoteCacheDir, outDir, selfContained, env: bundleEnv });
      const failures = [...discoveryFailures, ...result.failures];
      Object.assign(report, {
        bundleOnly: true,
        workDir: tempDir,
        entries: entries.length,
        prepMs: Math.round(result.prepMs),
        specifiers: result.specifiers,
        built: result.built.map((b) => ({
          extensionName: b.extensionName,
          extensionVersion: b.extensionVersion,
          kind: b.kind,
          relLabel: b.relLabel,
          entryPath: b.entryPath,
          extensionDir: b.extensionDir,
          filesDir: b.filesDir,
          repoDir: b.repoDir,
          bundlePath: b.bundlePath,
          bundleBytes: b.bundleBytes,
          buildMs: Math.round(b.buildMs),
        })),
        failures,
      });
      report.ok = failures.length === 0;
      if (writeReport) await writeReport(safeStringify(report, 2));
      else log(`\nBundled ${result.built.length}/${entries.length} entrypoint(s) into ${outDir} (${failures.length} failed).`);
      return report.ok ? 0 : 1;
    }

    log(`\nDiscovered ${entries.length} entrypoint(s) across ${new Set(entries.map((e) => e.extensionName)).size} extension(s).`);

    const result = await bundleAndLoadExtensions(entries, {
      cacheDir,
      remoteCacheDir,
      outDir,
      selfContained,
      env: bundleEnv,
    });
    const failures = [...discoveryFailures, ...result.failures];
    bundleFailed = failures.length > 0;
    Object.assign(report, {
      prepMs: Math.round(result.prepMs),
      specifiers: result.specifiers,
      loaded: result.loaded.map((l) => ({
        extensionName: l.extensionName,
        extensionVersion: l.extensionVersion,
        kind: l.resolvedKind,
        exportKey: l.exportKey,
        exportedType: l.exportedType,
        methods: l.methods,
        bundleBytes: l.bundleBytes,
        buildMs: Math.round(l.buildMs),
        loadMs: Math.round(l.loadMs),
        ...(l.augmentation ? { augmentation: true } : {}),
        ...(l.mergedInto ? { mergedInto: l.mergedInto } : {}),
        ...(l.augmentedBy ? { augmentedBy: l.augmentedBy } : {}),
      })),
      failures,
    });

    log(`Prepared dependencies in ${result.prepMs.toFixed(0)}ms: ${result.specifiers.join(", ") || "(none beyond host zod)"}\n`);
    log("=== Bundle + Load + Contract Validation ===");
    for (const item of result.loaded) {
      log(
        `PASS ${item.extensionName.padEnd(30)} ${item.resolvedKind.padEnd(10)} ${item.exportedType.padEnd(34)} ` +
          `(${(item.bundleBytes / 1024).toFixed(1)}KB, build ${item.buildMs.toFixed(0)}ms, load ${item.loadMs.toFixed(0)}ms) — ${item.details}`,
      );
    }
    for (const fail of failures) {
      log(`FAIL [${fail.stage}] ${fail.label}\n     ${fail.error}`);
    }

    if (runMethod) {
      stage = "select";
      const targetModel = selectModelToRun(result.loaded, typeFilter, runMethod);
      log(`\n=== Running ${targetModel.exportedType}.${runMethod}() ===`);
      let runResult: MethodRunResult;
      try {
        runResult = await runModelMethod(targetModel, runMethod, {
          globalArgs,
          inputs,
          repoDir: targetModel.repoDir,
        });
      } catch (err) {
        if (err instanceof MethodRunError) {
          stage = err.stage;
          if (err.partial) report.run = err.partial;
          throw err.cause ?? err;
        }
        stage = "execute";
        throw err;
      }
      report.run = runResult;
      log(`Completed in ${runResult.durationMs.toFixed(0)}ms`);
      if (runResult.logs.length > 0) {
        log(`Logs (${runResult.logs.length}):`);
        for (const line of runResult.logs) log(`  ${line}`);
      }
      if (runResult.resources.length > 0) {
        log(`Resources written (${runResult.resources.length}):`);
        for (const r of runResult.resources) {
          log(`  - [${r.specName}] ${r.name} (v${r.version})${r.sensitive ? " [sensitive]" : ""}`);
          log(safeStringify(r.data, 2).split("\n").map((l) => `    ${l}`).join("\n"));
        }
      }
      if (runResult.files.length > 0) {
        log(`Files written (${runResult.files.length}):`);
        for (const f of runResult.files) {
          log(`  - [${f.specName}] ${f.name} (v${f.version}, ${f.size} bytes${f.binary ? ", binary" : ""})`);
        }
      }
      if (runResult.returnValue !== undefined) {
        log(`Return value:\n${safeStringify(runResult.returnValue, 2)}`);
      }
    }

    report.ok = !bundleFailed;
    if (writeReport) {
      await writeReport(safeStringify(report, 2));
    } else {
      log(`\nSummary: ${result.loaded.length}/${entries.length} passed (${failures.length} failed).`);
      if (keep) log(`Kept working directory: ${tempDir}`);
    }
    return report.ok ? 0 : 1;
  } catch (err) {
    report.ok = false;
    report.error = describeFailure(stage, err);
    if (writeReport) {
      await writeReport(safeStringify(report, 2));
    } else {
      console.error(`Error [${stage}]: ${(err as Error)?.stack ?? String(err)}`);
      if (keep && tempDir) console.error(`Kept working directory: ${tempDir}`);
    }
    return stage === "arguments" ? 2 : 1;
  } finally {
    if (!keep && tempDir) removeBestEffort(tempDir);
  }
}

try {
  process.exit(await main());
} catch (err) {
  console.error((err as Error)?.stack ?? String(err));
  process.exit(1);
}
