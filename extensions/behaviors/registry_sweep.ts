/**
 * Registry sweep: runs buno's Swamp extension runner
 * (scripts/run-swamp-extension.ts) against every published Swamp extension
 * and records each result as swamp data.
 *
 * - `list` pages through `swamp extension search` and writes the `catalog`.
 * - `check` pulls one extension, bundles and loads it on Bun (load and
 *   contract validation only, never a method run) and writes its `result`.
 * - `summarize` reads every `result` and writes the `summary`.
 *
 * Driven by workflows/workflow-registry-sweep.yaml.
 */
import { z } from "npm:zod@4";

const RUNNER = "scripts/run-swamp-extension.ts";
const ERROR_LIMIT = 4000;

const CatalogEntrySchema = z.object({
  name: z.string(),
  slug: z.string(),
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

const truncate = (s: string, n = ERROR_LIMIT) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s);

async function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; env?: Record<string, string> },
): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }> {
  try {
    const out = await new Deno.Command(cmd, {
      args,
      cwd: opts.cwd,
      stdout: "piped",
      stderr: "piped",
      signal: opts.signal,
      env: opts.env,
    }).output();
    const dec = new TextDecoder();
    return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr), aborted: opts.signal.aborted };
  } catch (err) {
    if (opts.signal.aborted) return { code: null, stdout: "", stderr: String(err), aborted: true };
    throw err;
  }
}

/**
 * `cmd` in its own process group (via setsid, where there is one). When
 * `signal` aborts, and again once `cmd` exits, the whole group is killed: the
 * runner's children (`swamp extension pull`, `bun install`) never outlive it.
 */
async function runGroup(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; env?: Record<string, string> },
): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }> {
  const setsid = Deno.build.os === "linux";
  const child = new Deno.Command(setsid ? "setsid" : cmd, {
    args: setsid ? [cmd, ...args] : args,
    cwd: opts.cwd,
    env: opts.env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const killGroup = () => {
    try {
      if (setsid) Deno.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  if (opts.signal.aborted) killGroup();
  opts.signal.addEventListener("abort", killGroup, { once: true });
  try {
    const out = await child.output();
    const dec = new TextDecoder();
    return {
      code: opts.signal.aborted ? null : out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
      aborted: opts.signal.aborted,
    };
  } finally {
    opts.signal.removeEventListener("abort", killGroup);
    killGroup(); // Stragglers the runner left in the background.
  }
}

/**
 * The paths whose contents decide a result: the runner, the buno it runs on,
 * and this file, which classifies what the runner reports.
 */
const RUNNER_PATHS = [
  "src",
  "scripts",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "extensions/behaviors/registry_sweep.ts",
];

/**
 * The last commit that touched RUNNER_PATHS, with `-dirty-<hash>` when they have
 * uncommitted changes: the hash covers the changes themselves, so two different
 * dirty states never share a tag (and the workflow's guard re-checks after each edit).
 */
async function gitHead(repoDir: string, signal: AbortSignal): Promise<string> {
  const r = await run("git", ["log", "-1", "--format=%h", "--abbrev=12", "--", ...RUNNER_PATHS], { cwd: repoDir, signal });
  const head = r.stdout.trim() || "unknown";
  const diff = await run("git", ["diff", "HEAD", "--binary", "--", ...RUNNER_PATHS], { cwd: repoDir, signal });
  const untracked = await run("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...RUNNER_PATHS], {
    cwd: repoDir,
    signal,
  });
  const newFiles = untracked.stdout.split("\0").filter(Boolean).sort();
  if (!diff.stdout && newFiles.length === 0) return head;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [enc.encode(diff.stdout)];
  for (const f of newFiles) {
    parts.push(enc.encode(`\0${f}\0`));
    try {
      parts.push(await Deno.readFile(`${repoDir}/${f}`));
    } catch {
      // Removed since listing: the name alone still marks the state.
    }
  }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  const hex = [...digest.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${head}-dirty-${hex}`;
}

interface RunnerReport {
  ok?: boolean;
  error?: { stage?: string; message?: string };
  failures?: { label?: string; extensionName?: string; stage?: string; error?: string; message?: string }[];
  loaded?: { kind?: string; exportedType?: string; methods?: unknown[]; bundleBytes?: number }[];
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

/** First line of an error with volatile parts masked, so similar failures group together. */
export function errorPattern(error: string): string {
  return error.split("\n")[0]!
    .replace(/"[^"]*"/g, '"…"')
    .replace(/'[^']*'/g, "'…'")
    .replace(/(?:\/[\w.@+-]+)+/g, "<path>")
    .replace(/\d+/g, "N")
    .slice(0, 300);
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
  },
  methods: {
    list: {
      description: "List every published extension in the registry",
      arguments: z.object({
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
        limit: z.number().int().positive().optional().describe("Keep only the first N extensions (by name)"),
      }),
      execute: async (args: { channel: string; limit?: number }, context: Context) => {
        const perPage = 100;
        const extensions: z.infer<typeof CatalogEntrySchema>[] = [];
        let total = 0;
        for (let page = 1;; page++) {
          const r = await run(
            "swamp",
            ["extension", "search", "--json", "--sort", "name", "--per-page", String(perPage), "--page", String(page), "--channel", args.channel],
            { cwd: context.repoDir, signal: context.signal },
          );
          if (r.code !== 0) throw new Error(`swamp extension search page ${page} failed (exit ${r.code}): ${truncate(r.stderr)}`);
          const body = JSON.parse(r.stdout) as {
            extensions: { name: string; latestVersion: string | null; latestRc?: string | null; latestBeta?: string | null; contentTypes?: string[] }[];
            meta: { total: number };
          };
          total = body.meta.total;
          for (const e of body.extensions) {
            const version = (args.channel === "rc" ? e.latestRc : args.channel === "beta" ? e.latestBeta : null) ?? e.latestVersion ?? "";
            extensions.push({ name: e.name, slug: slugOf(e.name), version, contentTypes: e.contentTypes ?? [] });
          }
          if (body.extensions.length < perPage || extensions.length >= total) break;
        }
        const seen = new Set<string>();
        const unique = extensions.filter((e) => !seen.has(e.name) && seen.add(e.name));
        const kept = args.limit === undefined ? unique : unique.slice(0, args.limit);
        context.logger.info("Listed {count} of {total} extensions", { count: kept.length, total });
        const handle = await context.writeResource("catalog", "catalog", {
          channel: args.channel,
          total,
          bunoCommit: await gitHead(context.repoDir, context.signal),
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
        const work = await Deno.makeTempDir({ prefix: "registry-sweep-" });
        const started = performance.now();
        // Pin the catalog's version so the result describes the version it is recorded under.
        const spec = args.version ? `${args.name}@${args.version}` : args.name;
        let exit: Awaited<ReturnType<typeof runGroup>>;
        try {
          exit = await runGroup(
            "bun",
            [RUNNER, spec, "--json", "--trap-deno", "--channel", args.channel, "--cache-dir", `${work}/deps`],
            { cwd: context.repoDir, signal, env: { TMPDIR: work, TMP: work, TEMP: work } },
          );
        } finally {
          await Deno.remove(work, { recursive: true }).catch(() => {});
        }
        if (context.signal.aborted) throw new Error("cancelled");
        let report: RunnerReport | undefined;
        try {
          report = exit.stdout.trim() ? JSON.parse(exit.stdout) as RunnerReport : undefined;
        } catch {
          report = undefined;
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
  },
};
