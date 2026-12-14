/**
 * Method sweep: every method of every model in every published extension,
 * run offline under Deno (Swamp's own bundle, the reference) and under Bun
 * with buno (that bundle, and buno's own Bun.build() bundle), compared method
 * by method (scripts/run-method-diff.ts). A difference is attributed to
 * buno's runtime or its bundling.
 *
 * - `list` pages through `swamp extension search` and writes the `catalog`
 *   of extensions that publish models.
 * - `check` pulls one extension and installs its dependencies with network
 *   (no extension code runs), then runs the method sweep: bundling and all
 *   three runs in the bubblewrap sandbox with no network, no home directory
 *   and only a work directory writable, so no method reaches a real service;
 *   writes its `result` and removes everything it pulled.
 * - `summarize` reads every `result` and writes the `summary`.
 * - `cleanup` removes work directories that killed checks left behind.
 *
 * Driven by workflows/workflow-method-diff.yaml.
 */
import { z } from "npm:zod@4";
import {
  cleanup,
  codeTag,
  errorPattern,
  extensionSlug,
  listCatalog,
  prepareExtension,
  type ProcessResult,
  runGroup,
  SANDBOX_FAILED,
  tally,
  truncate,
} from "./_lib/sweep.ts";

const SCRIPT = "scripts/run-method-diff.ts";
const WORK_PREFIX = "method-diff-";

/** What decides a result: buno, the sweep and its harness, the bundler, and this file. */
const CODE_PATHS = [
  "src",
  "scripts/run-method-diff.ts",
  "scripts/method-child.ts",
  "scripts/run-swamp-extension.ts",
  "scripts/lib",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "extensions/behaviors/method_diff.ts",
  "extensions/behaviors/_lib",
];

const VARIANTS = ["deno", "bun-prebuilt", "bun-built"] as const;
const ATTRIBUTIONS = ["runtime", "bundling", "differs", "nondeterministic", "no-reference", "same"] as const;
const LEVELS = ["same", "soft", "hard"] as const;

const CatalogSchema = z.object({
  channel: z.string(),
  total: z.number(),
  bunoCommit: z.string(),
  listedAt: z.string(),
  extensions: z.array(z.object({
    name: z.string(),
    slug: z.string(),
    instance: z.string(),
    version: z.string(),
    contentTypes: z.array(z.string()),
  })),
});

/**
 * ok: every method agreed; differs: at least one method differed between
 * runs; no-reference: Swamp's bundle did not run under Deno, so there was
 * nothing to compare with; no-models: nothing to run; truncated: the time
 * budget ran out first.
 */
const OUTCOMES = ["ok", "differs", "no-reference", "no-models", "truncated", "pull-failed", "error", "timeout", "crash"] as const;

const DifferenceSchema = z.object({
  type: z.string(),
  method: z.string(),
  methodKind: z.string().optional(),
  inputsValid: z.boolean().nullable(),
  attribution: z.enum(ATTRIBUTIONS),
  level: z.enum(LEVELS),
  fields: z.array(z.string()),
  /** Per run: outcome, error kind and masked message. */
  brief: z.record(z.string(), z.string()),
  /** The full outcomes (values clipped), for the first differences. */
  outcomes: z.record(z.string(), z.unknown()).optional(),
});

const ResultSchema = z.object({
  extension: z.string(),
  extensionVersion: z.string(),
  bunoCommit: z.string(),
  outcome: z.enum(OUTCOMES),
  failedStage: z.string().nullable(),
  error: z.string().nullable(),
  denoVersion: z.string().nullable(),
  models: z.number(),
  methods: z.number(),
  /** Methods whose generated inputs and global arguments validate (the rest fail at the inputs stage, alike everywhere). */
  inputsValid: z.number(),
  prebuiltBundles: z.number(),
  builtBundles: z.number(),
  byAttribution: z.record(z.string(), z.number()),
  byLevel: z.record(z.string(), z.number()),
  /** Bundles that failed to load, per run. */
  loadFailures: z.record(z.string(), z.array(z.object({ bundle: z.string(), error: z.string() }))),
  differences: z.array(DifferenceSchema),
  durationMs: z.number(),
  checkedAt: z.string(),
});

const Count = z.object({ key: z.string(), count: z.number(), examples: z.array(z.string()) });

const SummarySchema = z.object({
  bunoCommit: z.string(),
  total: z.number(),
  byOutcome: z.record(z.string(), z.number()),
  methods: z.number(),
  inputsValid: z.number(),
  methodsByAttribution: z.record(z.string(), z.number()),
  methodsByLevel: z.record(z.string(), z.number()),
  /** Differences grouped by attribution, level, fields and the masked outcomes on each side. */
  topDifferences: z.array(Count),
  /** Extensions with a runtime difference (Deno vs buno on Swamp's own bundle), hard first. */
  runtimeDiffs: z.array(z.object({ extension: z.string(), hard: z.number(), soft: z.number() })),
  bundlingDiffs: z.array(z.object({ extension: z.string(), hard: z.number(), soft: z.number() })),
  /** Swamp bundles that load under Deno but not on buno, by error. */
  bunoLoadFailures: z.array(Count),
  /** buno's own bundles that do not load, in extensions whose Swamp bundles load on buno: bundling gaps. */
  bundlingLoadFailures: z.array(Count),
  /** Swamp bundles that do not load under Deno either (no reference). */
  referenceLoadFailures: z.array(Count),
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

interface DiffReport {
  ok?: boolean;
  runtime?: { deno?: string | null };
  models?: number;
  items?: number;
  inputsValid?: number;
  prebuilt?: number;
  built?: number;
  loads?: Record<string, { ok: number; failed: { bundle: string; error: string }[] } | null>;
  byAttribution?: Record<string, number>;
  byLevel?: Record<string, number>;
  results?: (z.infer<typeof DifferenceSchema> & { globalArgsValid?: boolean | null })[];
  truncated?: boolean;
  error?: { stage?: string; message?: string };
}

/** How many differences keep their full outcomes in a result (the rest keep their one-line briefs). */
const FULL_OUTCOMES = 15;
/** How many differences a result keeps at all. */
const MAX_DIFFERENCES = 200;

/** Classifies a method sweep run (after a successful prepare). */
export function classify(report: DiffReport | undefined, exit: ProcessResult): Pick<Result, "outcome" | "failedStage" | "error"> {
  if (exit.aborted) return { outcome: "timeout", failedStage: null, error: "method sweep timed out" };
  if (!report) {
    const tail = exit.stderr.trim().split("\n").slice(-20).join("\n");
    return { outcome: "crash", failedStage: null, error: truncate(tail || `exit ${exit.code} with no report`) };
  }
  if (report.error) {
    const stage = String(report.error.stage ?? "unknown");
    const message = String(report.error.message ?? "");
    if (stage === "plan" && message === "no model bundles to run") return { outcome: "no-models", failedStage: null, error: null };
    return { outcome: "error", failedStage: stage, error: truncate(message) };
  }
  if ((report.items ?? 0) === 0) return { outcome: "no-models", failedStage: null, error: null };
  const by = report.byAttribution ?? {};
  if ((by.runtime ?? 0) + (by.bundling ?? 0) + (by.differs ?? 0) > 0) return { outcome: "differs", failedStage: null, error: null };
  if (report.truncated) return { outcome: "truncated", failedStage: null, error: "time budget ran out" };
  if ((by["no-reference"] ?? 0) > 0 && (by.same ?? 0) === 0) return { outcome: "no-reference", failedStage: null, error: null };
  return { outcome: "ok", failedStage: null, error: null };
}

const CleanupSchema = z.object({ removed: z.array(z.string()), kept: z.number(), cleanedAt: z.string() });

export const behavior = {
  type: "@buno/method-diff",
  version: "2026.12.11.1",
  globalArguments: z.object({}),
  resources: {
    catalog: { description: "Every published extension with models at the time of listing", schema: CatalogSchema, lifetime: "infinite", garbageCollection: 10 },
    result: { description: "The method sweep of one extension", schema: ResultSchema, lifetime: "infinite", garbageCollection: 5 },
    summary: { description: "Totals and the most common differences over every recorded result", schema: SummarySchema, lifetime: "infinite", garbageCollection: 20 },
    cleanup: { description: "What the last cleanup removed", schema: CleanupSchema, lifetime: "infinite", garbageCollection: 5 },
  },
  methods: {
    list: {
      description: "List every published extension that has models",
      arguments: z.object({
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
        limit: z.number().int().positive().optional().describe("Keep only the first N extensions (by name)"),
      }),
      execute: async (args: { channel: string; limit?: number }, context: Context) => {
        const { total, extensions } = await listCatalog(args, "method-diff-", {
          cwd: context.repoDir,
          signal: context.signal,
          keep: (e) => e.contentTypes.includes("models"),
        });
        context.logger.info("Listed {count} extensions with models of {total}", { count: extensions.length, total });
        const handle = await context.writeResource("catalog", "catalog", {
          channel: args.channel,
          total,
          bunoCommit: await codeTag(context.repoDir, CODE_PATHS, context.signal),
          listedAt: new Date().toISOString(),
          extensions,
        });
        return { dataHandles: [handle] };
      },
    },

    check: {
      description: "Pull one extension and run every model method offline under Deno and under buno, comparing the outcomes",
      arguments: z.object({
        name: z.string().describe("Registry name, e.g. @swamp/aws/ec2"),
        version: z.string().default("").describe("The catalog's version, recorded with the result"),
        bunoCommit: z.string().default(""),
        timeoutSeconds: z.number().int().positive().default(900),
        methodTimeoutSeconds: z.number().int().positive().default(20),
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
      }),
      execute: async (
        args: { name: string; version: string; bunoCommit: string; timeoutSeconds: number; methodTimeoutSeconds: number; channel: string },
        context: Context,
      ) => {
        const deadline = Date.now() + args.timeoutSeconds * 1000;
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(args.timeoutSeconds * 1000)]);
        const work = await Deno.makeTempDir({ prefix: WORK_PREFIX });
        const started = performance.now();
        let classified: Pick<Result, "outcome" | "failedStage" | "error">;
        let report: DiffReport | undefined;
        try {
          // 1. Pull and install, with network: no extension code runs.
          const prep = await prepareExtension(context, work, args, signal);
          if (prep.exit.aborted) classified = { outcome: "timeout", failedStage: "prepare", error: "prepare timed out" };
          else if (!prep.report) {
            classified = { outcome: "crash", failedStage: "prepare", error: truncate(prep.exit.stderr.trim().split("\n").slice(-20).join("\n")) };
          } else if (prep.report.error) {
            const stage = String(prep.report.error.stage ?? "unknown");
            const message = String(prep.report.error.message ?? "");
            classified = stage === "discover" && message.startsWith("No Swamp extension entrypoints found")
              ? { outcome: "no-models", failedStage: null, error: null }
              : { outcome: stage === "pull" ? "pull-failed" : "error", failedStage: stage, error: truncate(message) };
          } else {
            // 2. Bundle and run in the sandbox, offline. The sweep stops itself
            // before the step's timeout, so what ran is still reported.
            const budget = Math.max(30, Math.floor((deadline - Date.now()) / 1000) - 30);
            const env = { TMPDIR: work, TMP: work, TEMP: work, BUN_INSTALL_CACHE_DIR: `${work}/bun-cache` };
            const exit = await runGroup(
              "bun",
              [
                SCRIPT,
                `${work}/runner/swamp-repo`,
                "--json",
                "--cache-dir",
                `${work}/deps`,
                "--work-dir",
                `${work}/md`,
                "--budget",
                String(budget),
                "--method-timeout",
                String(args.methodTimeoutSeconds),
              ],
              { cwd: context.repoDir, signal, env },
            );
            try {
              report = exit.stdout.trim() ? JSON.parse(exit.stdout) as DiffReport : undefined;
            } catch {
              report = undefined;
            }
            if (report?.error && SANDBOX_FAILED.test(String(report.error.message ?? ""))) {
              throw new Error(`sandbox failed to start, no result recorded: ${truncate(String(report.error.message))}`);
            }
            classified = classify(report, exit);
          }
        } finally {
          await Deno.remove(work, { recursive: true }).catch(() => {});
        }
        if (context.signal.aborted) throw new Error("cancelled");
        const order = { hard: 0, soft: 1, same: 2 } as const;
        const differences = (report?.results ?? [])
          .filter((r) => r.level !== "same")
          .sort((a, b) => order[a.level] - order[b.level] || ATTRIBUTIONS.indexOf(a.attribution) - ATTRIBUTIONS.indexOf(b.attribution))
          .slice(0, MAX_DIFFERENCES)
          .map((r, i) => {
            const { globalArgsValid: _g, outcomes, ...rest } = r;
            const json = outcomes ? JSON.stringify(outcomes) : "";
            return {
              ...rest,
              brief: Object.fromEntries(Object.entries(rest.brief).map(([k, v]) => [k, truncate(String(v), 600)])),
              ...(i < FULL_OUTCOMES && outcomes
                ? { outcomes: json.length <= 60_000 ? outcomes : { clipped: true, jsonLength: json.length } }
                : {}),
            };
          });
        const loadFailures: Result["loadFailures"] = {};
        for (const v of VARIANTS) {
          const failed = report?.loads?.[v]?.failed ?? [];
          if (failed.length > 0) loadFailures[v] = failed.slice(0, 20).map((f) => ({ bundle: f.bundle, error: truncate(f.error, 2000) }));
        }
        const result: Result = {
          extension: args.name,
          extensionVersion: args.version,
          bunoCommit: args.bunoCommit,
          ...classified,
          denoVersion: report?.runtime?.deno ?? null,
          models: report?.models ?? 0,
          methods: report?.items ?? 0,
          inputsValid: report?.inputsValid ?? 0,
          prebuiltBundles: report?.prebuilt ?? 0,
          builtBundles: report?.built ?? 0,
          byAttribution: report?.byAttribution ?? {},
          byLevel: report?.byLevel ?? {},
          loadFailures,
          differences,
          durationMs: Math.round(performance.now() - started),
          checkedAt: new Date().toISOString(),
        };
        context.logger.info("{extension}: {outcome} ({methods} methods)", { extension: args.name, outcome: result.outcome, methods: result.methods });
        const handle = await context.writeResource("result", extensionSlug(args.name), result);
        return { dataHandles: [handle] };
      },
    },

    summarize: {
      description: "Total every recorded method sweep result",
      arguments: z.object({
        bunoCommit: z.string().default("").describe("Only results from this code tag (default: all)"),
      }),
      execute: async (args: { bunoCommit: string }, context: Context) => {
        const records = await context.queryData(`modelType == "${context.modelType}" && specName == "result"`) as { attributes: Result }[];
        const newest = new Map<string, Result>();
        for (const { attributes: r } of records) {
          if (args.bunoCommit && r.bunoCommit !== args.bunoCommit) continue;
          const seen = newest.get(r.extension);
          if (!seen || r.checkedAt > seen.checkedAt) newest.set(r.extension, r);
        }
        const results = [...newest.values()].sort((a, b) => a.extension.localeCompare(b.extension));
        const byOutcome: Record<string, number> = {};
        const methodsByAttribution: Record<string, number> = {};
        const methodsByLevel: Record<string, number> = {};
        for (const r of results) {
          byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
          for (const [k, n] of Object.entries(r.byAttribution)) methodsByAttribution[k] = (methodsByAttribution[k] ?? 0) + n;
          for (const [k, n] of Object.entries(r.byLevel)) methodsByLevel[k] = (methodsByLevel[k] ?? 0) + n;
        }
        const diffs = results.flatMap((r) => r.differences.map((d) => ({ r, d })));
        const sideOf = (d: Result["differences"][number], v: string) => (d.brief[v] ?? "-").replace(/: .*$/, (m) => `: ${errorPattern(m.slice(2))}`);
        const perExt = (attribution: string) =>
          results
            .map((r) => {
              const ds = r.differences.filter((d) => d.attribution === attribution);
              return { extension: r.extension, hard: ds.filter((d) => d.level === "hard").length, soft: ds.filter((d) => d.level === "soft").length };
            })
            .filter((x) => x.hard + x.soft > 0)
            .sort((a, b) => b.hard - a.hard || b.soft - a.soft || a.extension.localeCompare(b.extension));
        const bunoLoad: { r: Result; error: string }[] = [];
        const refLoad: { r: Result; error: string }[] = [];
        const builtLoad: { r: Result; error: string }[] = [];
        for (const r of results) {
          const denoFailed = new Set((r.loadFailures.deno ?? []).map((f) => f.bundle));
          for (const f of r.loadFailures.deno ?? []) refLoad.push({ r, error: f.error });
          for (const f of r.loadFailures["bun-prebuilt"] ?? []) if (!denoFailed.has(f.bundle)) bunoLoad.push({ r, error: f.error });
          if ((r.loadFailures["bun-prebuilt"] ?? []).length === 0) {
            for (const f of r.loadFailures["bun-built"] ?? []) builtLoad.push({ r, error: f.error });
          }
        }
        const handle = await context.writeResource("summary", "summary", {
          bunoCommit: args.bunoCommit || "all",
          total: results.length,
          byOutcome,
          methods: results.reduce((n, r) => n + r.methods, 0),
          inputsValid: results.reduce((n, r) => n + r.inputsValid, 0),
          methodsByAttribution,
          methodsByLevel,
          topDifferences: tally(
            diffs,
            ({ d }) => `${d.attribution}/${d.level} [${d.fields.join(",")}] deno: ${sideOf(d, "deno")} | buno: ${sideOf(d, d.attribution === "bundling" ? "bun-built" : d.attribution === "differs" ? "bun-built" : "bun-prebuilt")}`,
            ({ r, d }) => `${r.extension} ${d.method}`,
          ).slice(0, 60),
          runtimeDiffs: perExt("runtime"),
          bundlingDiffs: perExt("bundling"),
          bunoLoadFailures: tally(bunoLoad, (x) => errorPattern(x.error), (x) => x.r.extension).slice(0, 40),
          bundlingLoadFailures: tally(builtLoad, (x) => errorPattern(x.error), (x) => x.r.extension).slice(0, 40),
          referenceLoadFailures: tally(refLoad, (x) => errorPattern(x.error), (x) => x.r.extension).slice(0, 40),
          failing: results
            .filter((r) => ["pull-failed", "error", "timeout", "crash", "truncated"].includes(r.outcome))
            .map((r) => ({ extension: r.extension, outcome: r.outcome, failedStage: r.failedStage })),
          summarizedAt: new Date().toISOString(),
        });
        context.logger.info("Summarized {total} method sweep results", { total: results.length });
        return { dataHandles: [handle] };
      },
    },

    cleanup: {
      description: "Remove work directories killed checks left behind",
      arguments: z.object({
        minAgeMinutes: z.number().int().nonnegative().default(120)
          .describe("Only remove leftovers older than this, so running checks keep theirs"),
      }),
      execute: async (args: { minAgeMinutes: number }, context: Context) => {
        const r = await cleanup([], [WORK_PREFIX], args.minAgeMinutes * 60_000);
        context.logger.info("Removed {removed} leftovers, kept {kept}", { removed: r.removed.length, kept: r.kept });
        const handle = await context.writeResource("cleanup", "cleanup", { ...r, cleanedAt: new Date().toISOString() });
        return { dataHandles: [handle] };
      },
    },
  },
};
