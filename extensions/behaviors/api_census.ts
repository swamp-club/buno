/**
 * API census: which `Deno.*` members, Node builtins and imports every
 * published Swamp extension uses, joined with buno's README matrix status for
 * each member (scripts/run-api-census.ts), so the members buno lacks or
 * implements with a difference can be ranked by how many extensions reach
 * them, whether or not those extensions load.
 *
 * - `list` pages through `swamp extension search` and writes the `catalog`.
 * - `check` pulls one extension and installs its dependencies with network
 *   (no extension code runs), then runs the census: a static scan of its own
 *   sources and of its Bun.build() bundles, built offline in the bubblewrap
 *   sandbox (Bun macros run at bundle time); writes its `result` and removes
 *   everything it pulled.
 * - `summarize` reads every `result` and writes the `summary`: members by
 *   reach, gaps ranked, Node builtins, packages and hosts.
 * - `cleanup` removes work directories that killed checks left behind.
 *
 * Driven by workflows/workflow-api-census.yaml.
 */
import { z } from "npm:zod@4";
import {
  cleanup,
  codeTag,
  extensionSlug,
  listCatalog,
  prepareExtension,
  type ProcessResult,
  runGroup,
  SANDBOX_FAILED,
  tally,
  truncate,
} from "./_lib/sweep.ts";

const SCRIPT = "scripts/run-api-census.ts";
const WORK_PREFIX = "api-census-";

/** What decides a result: the census and the bundling it scans, the matrix statuses, and this file. */
const CODE_PATHS = [
  "src/imports",
  "scripts/run-api-census.ts",
  "scripts/run-swamp-extension.ts",
  "scripts/lib",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "extensions/behaviors/api_census.ts",
  "extensions/behaviors/_lib",
];

const STATUSES = ["yes", "partial", "phase4", "internal", "not-in-deno"] as const;

const ScanSchema = z.object({
  deno: z.record(z.string(), z.number()),
  denoPaths: z.record(z.string(), z.number()),
  dynamicDeno: z.number(),
  nodeBuiltins: z.array(z.string()),
  npm: z.array(z.string()),
  jsr: z.array(z.string()),
  remoteHosts: z.array(z.string()),
  bare: z.array(z.string()),
});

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

const OUTCOMES = ["ok", "partial", "no-entries", "pull-failed", "error", "timeout", "crash"] as const;

const ResultSchema = z.object({
  extension: z.string(),
  extensionVersion: z.string(),
  bunoCommit: z.string(),
  /** ok: everything scanned; partial: some entries did not bundle (their sources were still scanned). */
  outcome: z.enum(OUTCOMES),
  failedStage: z.string().nullable(),
  error: z.string().nullable(),
  entries: z.number(),
  built: z.number(),
  sourceFiles: z.number(),
  direct: ScanSchema,
  transitive: ScanSchema,
  gaps: z.array(z.object({
    member: z.string(),
    status: z.enum(STATUSES),
    note: z.string().optional(),
    where: z.enum(["direct", "transitive"]),
    uses: z.number(),
  })),
  memberStatus: z.record(z.string(), z.enum(STATUSES)),
  failures: z.array(z.object({ label: z.string(), stage: z.string(), error: z.string() })),
  durationMs: z.number(),
  checkedAt: z.string(),
});

const Reach = z.object({ key: z.string(), count: z.number(), examples: z.array(z.string()) });

const SummarySchema = z.object({
  bunoCommit: z.string(),
  total: z.number(),
  byOutcome: z.record(z.string(), z.number()),
  /** Extensions scanned (ok or partial). */
  scanned: z.number(),
  /** Every member used, with how many extensions use it in their own code and in what ships. */
  members: z.array(z.object({
    member: z.string(),
    status: z.enum(STATUSES),
    direct: z.number(),
    transitive: z.number(),
  })),
  /** Members whose status is not `yes`, by how many extensions reach them. */
  gaps: z.array(z.object({
    member: z.string(),
    status: z.enum(STATUSES),
    note: z.string().optional(),
    direct: z.number(),
    transitive: z.number(),
    examples: z.array(z.string()),
  })),
  extensionsWithGaps: z.number(),
  extensionsWithDirectGaps: z.number(),
  /** `Deno.<member>.<key>` paths by extensions reaching them (transitive). */
  denoPaths: z.array(Reach),
  /** Extensions reaching `Deno` through a computed key or an alias, which the scan cannot name. */
  dynamicDeno: z.object({ direct: z.number(), transitive: z.number(), examples: z.array(z.string()) }),
  nodeBuiltins: z.array(Reach),
  npm: z.array(Reach),
  jsr: z.array(Reach),
  remoteHosts: z.array(Reach),
  failing: z.array(z.object({ extension: z.string(), outcome: z.string(), failedStage: z.string().nullable() })),
  summarizedAt: z.string(),
});

type Result = z.infer<typeof ResultSchema>;
type Scan = z.infer<typeof ScanSchema>;

interface Context {
  repoDir: string;
  signal: AbortSignal;
  logger: { info(msg: string, props?: Record<string, unknown>): void; warn(msg: string, props?: Record<string, unknown>): void };
  writeResource(spec: string, name: string, data: Record<string, unknown>): Promise<{ name: string }>;
  queryData(predicate: string, select?: string): Promise<unknown[]>;
  modelType: string;
}

const emptyScan = (): Scan => ({ deno: {}, denoPaths: {}, dynamicDeno: 0, nodeBuiltins: [], npm: [], jsr: [], remoteHosts: [], bare: [] });

interface CensusReport {
  ok?: boolean;
  entries?: number;
  built?: number;
  sourceFiles?: number;
  failures?: { label?: string; stage?: string; error?: string }[];
  direct?: Scan;
  transitive?: Scan;
  gaps?: Result["gaps"];
  memberStatus?: Result["memberStatus"];
  error?: { stage?: string; message?: string };
}

function parse<T>(stdout: string): T | undefined {
  try {
    return stdout.trim() ? JSON.parse(stdout) as T : undefined;
  } catch {
    return undefined;
  }
}

/** Classifies a census run (after a successful prepare). */
export function classify(
  report: CensusReport | undefined,
  exit: ProcessResult,
): Pick<Result, "outcome" | "failedStage" | "error"> {
  if (exit.aborted) return { outcome: "timeout", failedStage: null, error: "census timed out" };
  if (!report) {
    const tail = exit.stderr.trim().split("\n").slice(-20).join("\n");
    return { outcome: "crash", failedStage: null, error: truncate(tail || `exit ${exit.code} with no report`) };
  }
  if (report.error) {
    const stage = String(report.error.stage ?? "unknown");
    const message = String(report.error.message ?? "");
    if (stage === "discover" && message.startsWith("No Swamp extension entrypoints found")) {
      return { outcome: "no-entries", failedStage: null, error: null };
    }
    // Discovered and scanned, but bundling stopped early: the sources still count.
    if ((report.sourceFiles ?? 0) > 0) return { outcome: "partial", failedStage: stage, error: truncate(message) };
    return { outcome: "error", failedStage: stage, error: truncate(message) };
  }
  const failures = report.failures ?? [];
  if (failures.length > 0) {
    return { outcome: "partial", failedStage: String(failures[0]!.stage ?? "bundle"), error: truncate(String(failures[0]!.error ?? "")) };
  }
  return { outcome: "ok", failedStage: null, error: null };
}

const CleanupSchema = z.object({ removed: z.array(z.string()), kept: z.number(), cleanedAt: z.string() });

export const behavior = {
  type: "@buno/api-census",
  version: "2026.12.11.1",
  globalArguments: z.object({}),
  resources: {
    catalog: { description: "Every published extension at the time of listing", schema: CatalogSchema, lifetime: "infinite", garbageCollection: 10 },
    result: { description: "The API census of one extension", schema: ResultSchema, lifetime: "infinite", garbageCollection: 5 },
    summary: { description: "Members, gaps, builtins and packages over every recorded result", schema: SummarySchema, lifetime: "infinite", garbageCollection: 20 },
    cleanup: { description: "What the last cleanup removed", schema: CleanupSchema, lifetime: "infinite", garbageCollection: 5 },
  },
  methods: {
    list: {
      description: "List every published extension in the registry",
      arguments: z.object({
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
        limit: z.number().int().positive().optional().describe("Keep only the first N extensions (by name)"),
      }),
      execute: async (args: { channel: string; limit?: number }, context: Context) => {
        const { total, extensions } = await listCatalog(args, "api-census-", { cwd: context.repoDir, signal: context.signal });
        context.logger.info("Listed {count} of {total} extensions", { count: extensions.length, total });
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
      description: "Pull one extension and scan its sources and bundles for the Deno APIs, builtins and imports it uses",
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
        const work = await Deno.makeTempDir({ prefix: WORK_PREFIX });
        const started = performance.now();
        let classified: Pick<Result, "outcome" | "failedStage" | "error">;
        let report: CensusReport | undefined;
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
              ? { outcome: "no-entries", failedStage: null, error: null }
              : { outcome: stage === "pull" ? "pull-failed" : "error", failedStage: stage, error: truncate(message) };
          } else {
            // 2. Scan; the census bundles in the sandbox, offline.
            const env = { TMPDIR: work, TMP: work, TEMP: work, BUN_INSTALL_CACHE_DIR: `${work}/bun-cache` };
            const exit = await runGroup(
              "bun",
              [SCRIPT, `${work}/runner/swamp-repo`, "--json", "--cache-dir", `${work}/deps`, "--work-dir", `${work}/census`],
              { cwd: context.repoDir, signal, env },
            );
            report = parse<CensusReport>(exit.stdout);
            if (report?.error && SANDBOX_FAILED.test(String(report.error.message ?? ""))) {
              throw new Error(`sandbox failed to start, no result recorded: ${truncate(String(report.error.message))}`);
            }
            classified = classify(report, exit);
          }
        } finally {
          await Deno.remove(work, { recursive: true }).catch(() => {});
        }
        if (context.signal.aborted) throw new Error("cancelled");
        const result: Result = {
          extension: args.name,
          extensionVersion: args.version,
          bunoCommit: args.bunoCommit,
          ...classified,
          entries: report?.entries ?? 0,
          built: report?.built ?? 0,
          sourceFiles: report?.sourceFiles ?? 0,
          direct: report?.direct ?? emptyScan(),
          transitive: report?.transitive ?? emptyScan(),
          gaps: (report?.gaps ?? []).map((g) => ({ ...g, ...(g.note ? { note: truncate(g.note, 500) } : {}) })),
          memberStatus: report?.memberStatus ?? {},
          failures: (report?.failures ?? []).slice(0, 20).map((f) => ({
            label: String(f.label ?? ""),
            stage: String(f.stage ?? ""),
            error: truncate(String(f.error ?? ""), 2000),
          })),
          durationMs: Math.round(performance.now() - started),
          checkedAt: new Date().toISOString(),
        };
        context.logger.info("{extension}: {outcome}, {gaps} gaps", { extension: args.name, outcome: result.outcome, gaps: result.gaps.length });
        const handle = await context.writeResource("result", extensionSlug(args.name), result);
        return { dataHandles: [handle] };
      },
    },

    summarize: {
      description: "Total every recorded census result",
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
        const scanned = results.filter((r) => r.outcome === "ok" || r.outcome === "partial");
        const byOutcome: Record<string, number> = {};
        for (const r of results) byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;

        const status = new Map<string, Result["memberStatus"][string]>();
        const direct = new Map<string, number>();
        const transitive = new Map<string, number>();
        for (const r of scanned) {
          for (const [m, s] of Object.entries(r.memberStatus)) status.set(m, s);
          for (const m of Object.keys(r.direct.deno)) direct.set(m, (direct.get(m) ?? 0) + 1);
          for (const m of new Set([...Object.keys(r.transitive.deno), ...Object.keys(r.direct.deno)])) {
            transitive.set(m, (transitive.get(m) ?? 0) + 1);
          }
        }
        const members = [...transitive.keys()]
          .map((member) => ({ member, status: status.get(member) ?? "not-in-deno", direct: direct.get(member) ?? 0, transitive: transitive.get(member) ?? 0 }))
          .sort((a, b) => b.transitive - a.transitive || b.direct - a.direct || a.member.localeCompare(b.member));

        const gapNotes = new Map<string, string>();
        const gapExamples = new Map<string, string[]>();
        for (const r of scanned) {
          for (const g of r.gaps) {
            if (g.note) gapNotes.set(g.member, g.note);
            const ex = gapExamples.get(g.member) ?? [];
            // Extensions using it in their own code first.
            if (ex.length < 8 && (g.where === "direct" || ex.length < 4)) ex.push(r.extension);
            gapExamples.set(g.member, ex);
          }
        }
        const gaps = members
          .filter((m) => m.status !== "yes")
          .map((m) => ({ ...m, ...(gapNotes.has(m.member) ? { note: gapNotes.get(m.member)! } : {}), examples: gapExamples.get(m.member) ?? [] }));

        const name = (r: Result) => r.extension;
        const top = (rows: ReturnType<typeof tally>, n: number) => rows.slice(0, n);
        const handle = await context.writeResource("summary", "summary", {
          bunoCommit: args.bunoCommit || "all",
          total: results.length,
          byOutcome,
          scanned: scanned.length,
          members,
          gaps,
          extensionsWithGaps: scanned.filter((r) => r.gaps.length > 0).length,
          extensionsWithDirectGaps: scanned.filter((r) => r.gaps.some((g) => g.where === "direct")).length,
          denoPaths: top(tally(scanned, (r) => [...new Set([...Object.keys(r.transitive.denoPaths), ...Object.keys(r.direct.denoPaths)])], name), 150),
          dynamicDeno: {
            direct: scanned.filter((r) => r.direct.dynamicDeno > 0).length,
            transitive: scanned.filter((r) => r.transitive.dynamicDeno > 0).length,
            examples: scanned.filter((r) => r.direct.dynamicDeno > 0).slice(0, 10).map(name),
          },
          nodeBuiltins: top(tally(scanned, (r) => [...new Set([...r.transitive.nodeBuiltins, ...r.direct.nodeBuiltins])], name), 80),
          npm: top(tally(scanned, (r) => r.direct.npm, name), 80),
          jsr: top(tally(scanned, (r) => r.direct.jsr, name), 80),
          remoteHosts: top(tally(scanned, (r) => r.direct.remoteHosts, name), 40),
          failing: results
            .filter((r) => !["ok", "no-entries"].includes(r.outcome))
            .map((r) => ({ extension: r.extension, outcome: r.outcome, failedStage: r.failedStage })),
          summarizedAt: new Date().toISOString(),
        });
        context.logger.info("Summarized {total} census results, {gaps} gap members", { total: results.length, gaps: gaps.length });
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
