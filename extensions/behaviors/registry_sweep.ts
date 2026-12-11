/**
 * Registry sweep: runs buno's Swamp extension runner
 * (scripts/run-swamp-extension.ts) against every published Swamp extension
 * and records each result as swamp data.
 *
 * - `list` pages through `swamp extension search` and writes the `catalog`.
 * - `check` pulls one extension, installs its dependencies and fetches its
 *   http(s) modules (no extension code runs), then bundles, loads and validates it on Bun inside a
 *   bubblewrap sandbox with no network and no home directory
 *   (scripts/lib/sandbox.ts; never a method run), writes its `result`, and
 *   removes everything it pulled and installed.
 * - `summarize` reads every `result` and writes the `summary`.
 * - `cleanup` removes work directories that killed checks left behind.
 *
 * Driven by workflows/workflow-registry-sweep.yaml.
 */
import { z } from "npm:zod@4";
import { cleanup, codeTag, errorPattern, instanceName, runGroup, searchRegistry, truncate } from "./_lib/sweep.ts";

const RUNNER = "scripts/run-swamp-extension.ts";
const SANDBOX = "scripts/lib/sandbox.ts";
const WORK_PREFIX = "registry-sweep-";

const CatalogEntrySchema = z.object({
  name: z.string(),
  slug: z.string(),
  /** The behavior instance its check runs on (one per extension: an instance's runs take turns on its lock). */
  instance: z.string(),
  version: z.string(),
  contentTypes: z.array(z.string()),
});

const CatalogSchema = z.object({
  channel: z.string(),
  total: z.number(),
  bunoCommit: z.string(),
  listedAt: z.string(),
  extensions: z.array(CatalogEntrySchema),
});

const OUTCOMES = ["ok", "no-entries", "load-failed", "pull-failed", "error", "timeout", "crash"] as const;

const ResultSchema = z.object({
  extension: z.string(),
  extensionVersion: z.string(),
  bunoCommit: z.string(),
  outcome: z.enum(OUTCOMES),
  /** The stage of the first failure: pull, discover, bundle, load, validate, ... */
  failedStage: z.string().nullable(),
  error: z.string().nullable(),
  failures: z.array(z.object({ label: z.string(), stage: z.string(), error: z.string() })),
  loaded: z.array(z.object({
    kind: z.string(),
    exportedType: z.string(),
    methods: z.number(),
    bundleBytes: z.number(),
  })),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  checkedAt: z.string(),
});

const SummarySchema = z.object({
  bunoCommit: z.string(),
  total: z.number(),
  byOutcome: z.record(z.string(), z.number()),
  byFailedStage: z.record(z.string(), z.number()),
  /** The most common error messages (first line, digits and quoted names masked) with a few examples. */
  topErrors: z.array(z.object({ pattern: z.string(), count: z.number(), examples: z.array(z.string()) })),
  failing: z.array(z.object({ extension: z.string(), outcome: z.string(), failedStage: z.string().nullable() })),
  summarizedAt: z.string(),
});

type Result = z.infer<typeof ResultSchema>;

interface Context {
  repoDir: string;
  signal: AbortSignal;
  logger: { info(msg: string, props?: Record<string, unknown>): void; warn(msg: string, props?: Record<string, unknown>): void };
  writeResource(spec: string, name: string, data: Record<string, unknown>): Promise<{ name: string }>;
  queryData(predicate: string, select?: string): Promise<unknown[]>;
  modelType: string;
}

/** A data-name-safe slug for an extension name: `@scope/name/sub` → `scope--name--sub`. */
export function slugOf(name: string): string {
  return name.replace(/^@/, "").replace(/\//g, "--").replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * The paths whose contents decide a result: the runner, the buno it runs on,
 * and this file, which classifies what the runner reports.
 */
const RUNNER_PATHS = [
  "src",
  "scripts/run-swamp-extension.ts",
  "scripts/lib",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "extensions/behaviors/registry_sweep.ts",
  "extensions/behaviors/_lib",
];

interface RunnerReport {
  ok?: boolean;
  error?: { stage?: string; message?: string };
  failures?: { label?: string; extensionName?: string; stage?: string; error?: string; message?: string }[];
  loaded?: { kind?: string; exportedType?: string; methods?: unknown[]; bundleBytes?: number }[];
}

function parseReport(stdout: string): RunnerReport | undefined {
  try {
    return stdout.trim() ? JSON.parse(stdout) as RunnerReport : undefined;
  } catch {
    return undefined;
  }
}

/** Classifies one runner invocation. */
export function classify(
  report: RunnerReport | undefined,
  exit: { code: number | null; stderr: string; aborted: boolean },
): Pick<Result, "outcome" | "failedStage" | "error" | "failures" | "loaded"> {
  const empty = { failures: [], loaded: [] };
  if (exit.aborted) return { outcome: "timeout", failedStage: null, error: "runner timed out", ...empty };
  if (!report) {
    const tail = exit.stderr.trim().split("\n").slice(-20).join("\n");
    return { outcome: "crash", failedStage: null, error: truncate(tail || `exit ${exit.code} with no report`), ...empty };
  }
  const failures = (report.failures ?? []).map((f) => ({
    label: String(f.label ?? f.extensionName ?? ""),
    stage: String(f.stage ?? "discover"),
    error: truncate(String(f.error ?? f.message ?? "")),
  }));
  const loaded = (report.loaded ?? []).map((l) => ({
    kind: String(l.kind ?? ""),
    exportedType: String(l.exportedType ?? ""),
    methods: Array.isArray(l.methods) ? l.methods.length : 0,
    bundleBytes: typeof l.bundleBytes === "number" ? l.bundleBytes : 0,
  }));
  if (report.error) {
    const stage = String(report.error.stage ?? "unknown");
    // An extension with no code entrypoints (skills, workflows only) is not a failure.
    if (
      stage === "discover" && failures.length === 0 &&
      String(report.error.message ?? "").startsWith("No Swamp extension entrypoints found")
    ) {
      return { outcome: "no-entries", failedStage: null, error: null, failures, loaded };
    }
    return {
      outcome: stage === "pull" ? "pull-failed" : "error",
      failedStage: stage,
      error: truncate(String(report.error.message ?? "")),
      failures,
      loaded,
    };
  }
  if (failures.length > 0) {
    return { outcome: "load-failed", failedStage: failures[0]!.stage, error: failures[0]!.error, failures, loaded };
  }
  return { outcome: loaded.length > 0 ? "ok" : "no-entries", failedStage: null, error: null, failures, loaded };
}

const CleanupSchema = z.object({ removed: z.array(z.string()), kept: z.number(), cleanedAt: z.string() });

async function cleanupMethod(context: Context, dirs: string[], prefixes: string[], minAgeMinutes: number) {
  const r = await cleanup(dirs, prefixes, minAgeMinutes * 60_000);
  context.logger.info("Removed {removed} leftovers, kept {kept} that may belong to running checks", {
    removed: r.removed.length,
    kept: r.kept,
  });
  const handle = await context.writeResource("cleanup", "cleanup", { ...r, cleanedAt: new Date().toISOString() });
  return { dataHandles: [handle] };
}

export const behavior = {
  type: "@buno/registry-sweep",
  version: "2026.12.10.1",
  globalArguments: z.object({}),
  resources: {
    catalog: {
      description: "Every published extension at the time of listing",
      schema: CatalogSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    result: {
      description: "The extension runner's result for one extension",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    summary: {
      description: "Totals over every recorded result",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    cleanup: {
      description: "What the last cleanup removed",
      schema: CleanupSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    list: {
      description: "List every published extension in the registry",
      arguments: z.object({
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
        limit: z.number().int().positive().optional().describe("Keep only the first N extensions (by name)"),
      }),
      execute: async (args: { channel: string; limit?: number }, context: Context) => {
        const listed = await searchRegistry(args.channel, { cwd: context.repoDir, signal: context.signal }) as {
          name: string;
          latestVersion: string | null;
          latestRc?: string | null;
          latestBeta?: string | null;
          contentTypes?: string[];
        }[];
        const total = listed.length;
        const extensions = listed.map((e) => {
          const version = (args.channel === "rc" ? e.latestRc : args.channel === "beta" ? e.latestBeta : null) ??
            e.latestVersion ?? "";
          const slug = slugOf(e.name);
          return { name: e.name, slug, instance: instanceName("registry-sweep-", slug), version, contentTypes: e.contentTypes ?? [] };
        });
        const seen = new Set<string>();
        const unique = extensions.filter((e) => !seen.has(e.name) && seen.add(e.name));
        const kept = args.limit === undefined ? unique : unique.slice(0, args.limit);
        context.logger.info("Listed {count} of {total} extensions", { count: kept.length, total });
        const handle = await context.writeResource("catalog", "catalog", {
          channel: args.channel,
          total,
          bunoCommit: await codeTag(context.repoDir, RUNNER_PATHS, context.signal),
          listedAt: new Date().toISOString(),
          extensions: kept,
        });
        return { dataHandles: [handle] };
      },
    },

    check: {
      description: "Pull, bundle, load and validate one extension with buno's runner (no method is run)",
      arguments: z.object({
        name: z.string().describe("Registry name, e.g. @swamp/aws/ec2"),
        version: z.string().default("").describe("The catalog's version, recorded with the result"),
        bunoCommit: z.string().default(""),
        timeoutSeconds: z.number().int().positive().default(300),
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
      }),
      execute: async (
        args: { name: string; version: string; bunoCommit: string; timeoutSeconds: number; channel: string },
        context: Context,
      ) => {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(args.timeoutSeconds * 1000)]);
        // Each check gets its own temporary directory, removed afterwards: the
        // runner's scratch repo (TMPDIR) and a dependency cache of its own, so a
        // result never depends on which extensions were checked before it, and
        // concurrent checks never wait on one install lock.
        const work = await Deno.makeTempDir({ prefix: WORK_PREFIX });
        const started = performance.now();
        // Pin the catalog's version so the result describes the version it is recorded under.
        const spec = args.version ? `${args.name}@${args.version}` : args.name;
        // A Bun install cache of its own: Bun hardlinks node_modules files from its
        // cache, and the sandbox can write to them, so the user's cache stays out of reach.
        const env = { TMPDIR: work, TMP: work, TEMP: work, BUN_INSTALL_CACHE_DIR: `${work}/bun-cache` };
        const deps = `${work}/deps`;
        let exit: Awaited<ReturnType<typeof runGroup>>;
        let sandboxed = false;
        try {
          // 1. Pull and install, with network: no extension code runs.
          exit = await runGroup(
            "bun",
            [RUNNER, spec, "--json", "--prepare-only", "--work-dir", `${work}/runner`, "--channel", args.channel, "--cache-dir", deps],
            { cwd: context.repoDir, signal, env },
          );
          const prepared = parseReport(exit.stdout);
          // 2. Bundle, import and validate in the sandbox, offline: the same cache is a hit.
          if (prepared && !prepared.error && !exit.aborted) {
            sandboxed = true;
            exit = await runGroup(
              "bun",
              [
                SANDBOX,
                "--rw",
                work,
                "--cwd",
                context.repoDir,
                "--",
                "bun",
                RUNNER,
                `${work}/runner/swamp-repo`,
                "--json",
                "--trap-deno",
                "--cache-dir",
                deps,
              ],
              { cwd: context.repoDir, signal, env },
            );
          }
        } finally {
          await Deno.remove(work, { recursive: true }).catch(() => {});
        }
        if (context.signal.aborted) throw new Error("cancelled");
        const report = parseReport(exit.stdout);
        // A sandbox that never started (no bwrap, user namespaces blocked) says
        // nothing about the extension: fail the step instead of recording a
        // `crash` the guard would then skip on every later run.
        if (sandboxed && !report && !exit.aborted && /^bwrap: |sandbox: bwrap/m.test(exit.stderr)) {
          throw new Error(`sandbox failed to start, no result recorded: ${truncate(exit.stderr.trim())}`);
        }
        const result: Result = {
          extension: args.name,
          extensionVersion: args.version,
          bunoCommit: args.bunoCommit,
          ...classify(report, exit),
          exitCode: exit.code,
          durationMs: Math.round(performance.now() - started),
          checkedAt: new Date().toISOString(),
        };
        context.logger.info("{extension}: {outcome}", { extension: args.name, outcome: result.outcome });
        const handle = await context.writeResource("result", slugOf(args.name), result);
        return { dataHandles: [handle] };
      },
    },

    summarize: {
      description: "Total every recorded result",
      arguments: z.object({
        bunoCommit: z.string().default("").describe("Only results from this buno commit (default: all)"),
      }),
      execute: async (args: { bunoCommit: string }, context: Context) => {
        const records = await context.queryData(
          `modelType == "${context.modelType}" && specName == "result"`,
        ) as { attributes: Result }[];
        // The newest result per extension: an extension can have results under
        // more than one behavior instance (one per check, plus older layouts).
        const newest = new Map<string, Result>();
        for (const { attributes: r } of records) {
          if (args.bunoCommit && r.bunoCommit !== args.bunoCommit) continue;
          const seen = newest.get(r.extension);
          if (!seen || r.checkedAt > seen.checkedAt) newest.set(r.extension, r);
        }
        const results = [...newest.values()];
        const byOutcome: Record<string, number> = {};
        const byFailedStage: Record<string, number> = {};
        const patterns = new Map<string, { count: number; examples: string[] }>();
        for (const r of results) {
          byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
          if (r.failedStage) byFailedStage[r.failedStage] = (byFailedStage[r.failedStage] ?? 0) + 1;
          if (r.error) {
            const p = errorPattern(r.error);
            const entry = patterns.get(p) ?? { count: 0, examples: [] };
            entry.count++;
            if (entry.examples.length < 5) entry.examples.push(r.extension);
            patterns.set(p, entry);
          }
        }
        const failing = results
          .filter((r) => r.outcome !== "ok" && r.outcome !== "no-entries")
          .map((r) => ({ extension: r.extension, outcome: r.outcome, failedStage: r.failedStage }))
          .sort((a, b) => a.extension.localeCompare(b.extension));
        const handle = await context.writeResource("summary", "summary", {
          bunoCommit: args.bunoCommit || "all",
          total: results.length,
          byOutcome,
          byFailedStage,
          topErrors: [...patterns].map(([pattern, v]) => ({ pattern, ...v }))
            .sort((a, b) => b.count - a.count).slice(0, 40),
          failing,
          summarizedAt: new Date().toISOString(),
        });
        context.logger.info("Summarized {total} results", { total: results.length });
        return { dataHandles: [handle] };
      },
    },

    cleanup: {
      description: "Remove work directories killed checks left behind, and the old shared dependency cache",
      arguments: z.object({
        minAgeMinutes: z.number().int().nonnegative().default(120)
          .describe("Only remove leftovers older than this, so running checks keep theirs"),
      }),
      execute: (args: { minAgeMinutes: number }, context: Context) =>
        cleanupMethod(context, [`${context.repoDir}/.cache/registry-sweep`], [WORK_PREFIX], args.minAgeMinutes),
    },
  },
};
