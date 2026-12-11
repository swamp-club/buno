/**
 * Repo tests: runs the source repositories of published Swamp extensions
 * through scripts/run-repo-tests.ts, which runs each repository's own tests
 * under Deno and under Bun with buno and compares them test by test.
 *
 * - `list` collects the verified source repositories of every published
 *   extension (one entry per repository, with the extensions it publishes)
 *   and each one's current HEAD commit.
 * - `test` runs one repository and writes its `result` (every regression,
 *   missing and skipped test) and its `tests` file (every test, one JSON
 *   line each, with its outcome under each runtime): the clone, its
 *   dependencies and both test runs live in a temporary directory removed
 *   afterwards, and the tests run in a bubblewrap sandbox (no home
 *   directory; network, so buno can fetch http(s) imports).
 * - `summarize` reads every `result` and writes the `summary`.
 * - `cleanup` removes the shared Deno cache and work directories that killed
 *   runs left behind.
 *
 * Driven by workflows/workflow-repo-tests.yaml.
 */
import { z } from "npm:zod@4";
import {
  cleanup,
  codeTag,
  errorPattern,
  instanceName,
  mapLimit,
  run,
  runGroup,
  searchRegistry,
  shortHash,
  truncate,
} from "./_lib/sweep.ts";

const SCRIPT = "scripts/run-repo-tests.ts";
const WORK_PREFIX = "repo-tests-";
/** The Deno module cache the runs of one sweep share; `cleanup` removes it. */
const denoDir = (repoDir: string) => `${repoDir}/.cache/repo-tests/deno`;
/** The data name of a repository's `tests` file. */
export const testsName = (slug: string) => `tests-${slug}`;

/** The paths whose contents decide a result. */
const CODE_PATHS = [
  "src",
  "scripts/run-repo-tests.ts",
  "scripts/lib",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "extensions/behaviors/repo_tests.ts",
  "extensions/behaviors/_lib",
];

const RepoEntrySchema = z.object({
  repo: z.string(),
  slug: z.string(),
  /** The behavior instance its run uses (one per repository). */
  instance: z.string(),
  headCommit: z.string(),
  extensions: z.array(z.string()),
});

const CatalogSchema = z.object({
  channel: z.string(),
  extensionsListed: z.number(),
  extensionsWithRepo: z.number(),
  codeTag: z.string(),
  listedAt: z.string(),
  repos: z.array(RepoEntrySchema),
});

const OUTCOMES = ["match", "regressions", "baseline-failed", "no-tests", "clone-failed", "error", "timeout", "crash"] as const;
const Totals = z.object({ passed: z.number(), failed: z.number(), skipped: z.number() });

const ResultSchema = z.object({
  repo: z.string(),
  extensions: z.array(z.string()),
  commit: z.string().nullable(),
  commitDate: z.string().nullable(),
  codeTag: z.string(),
  outcome: z.enum(OUTCOMES),
  error: z.string().nullable(),
  testFiles: z.number(),
  groups: z.number(),
  deno: Totals,
  buno: Totals,
  /** Passed under Deno, failed under buno. */
  regressions: z.number(),
  /** Passed under Deno, not reported by buno. */
  missingInBuno: z.number(),
  bunoOnlyPasses: z.number(),
  /** "bwrap" when the tests ran in the sandbox. */
  sandbox: z.string().nullable(),
  denoVersion: z.string().nullable(),
  bunVersion: z.string().nullable(),
  /**
   * Every regression ("failed": passed under Deno, failed under buno), every
   * test buno did not report ("missing") and every test either runtime
   * skipped ("skipped": the message gives each runtime's outcome).
   */
  details: z.array(z.object({ dir: z.string(), file: z.string(), name: z.string(), message: z.string(), kind: z.string() })),
  /** The data name of the `tests` file with every test of this run; null when there was none. */
  testsData: z.string().nullable(),
  /** Runs that produced no report, install and dependency-preparation errors. */
  groupErrors: z.array(z.object({ dir: z.string(), phase: z.string(), error: z.string() })),
  durationMs: z.number(),
  checkedAt: z.string(),
});

const CleanupSchema = z.object({ removed: z.array(z.string()), kept: z.number(), cleanedAt: z.string() });

const SummarySchema = z.object({
  codeTag: z.string(),
  repos: z.number(),
  byOutcome: z.record(z.string(), z.number()),
  deno: Totals,
  buno: Totals,
  regressions: z.number(),
  missingInBuno: z.number(),
  /** The most common buno failure messages among regressions, with example repositories. */
  topRegressions: z.array(z.object({ pattern: z.string(), tests: z.number(), repos: z.array(z.string()) })),
  /** Repositories with regressions, most first. */
  regressing: z.array(z.object({ repo: z.string(), regressions: z.number(), missingInBuno: z.number() })),
  summarizedAt: z.string(),
});

type Result = z.infer<typeof ResultSchema>;

interface Context {
  repoDir: string;
  signal: AbortSignal;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource(spec: string, name: string, data: Record<string, unknown>): Promise<{ name: string }>;
  createFileWriter(spec: string, name: string): { writeText(text: string): Promise<{ name: string }> };
  queryData(predicate: string, select?: string): Promise<unknown[]>;
  modelType: string;
}

/**
 * `https://github.com/Owner/Repo.js` → `github_com--owner--repo_js-<hash>`: a
 * repository path with characters the slug folds (`.` in `repo.js`) gets a hash
 * of its path, so `owner/repo.js` and `owner/repo_js` keep separate results.
 */
export function repoSlug(url: string): string {
  const host = url.replace(/^https:\/\//, "").replace(/\.git$/, "").replace(/\/+$/, "").toLowerCase();
  const [domain = "", ...rest] = host.split("/");
  const path = rest.join("/");
  const slug = `${domain}/${path}`.replace(/\//g, "--").replace(/[^a-z0-9_-]/g, "_");
  return /[^a-z0-9_\/-]/.test(path) ? `${slug}-${shortHash(path)}` : slug;
}

const ALLOWED_REPO = /^https:\/\/(?:github\.com|codeberg\.org)\/[\w.-]+\/[\w.-]+?(?:\.git)?\/?$/;

type Outcome = "passed" | "failed" | "skipped";

interface TestRecord {
  file: string;
  name: string;
  deno: Outcome | null;
  buno: Outcome | null;
  denoMessage?: string;
  bunoMessage?: string;
  /** An extra copy of a name the other runtime reported fewer times. */
  repeat?: true;
}

interface ScriptReport {
  ok?: boolean;
  error?: string;
  sandbox?: string;
  denoVersion?: string | null;
  bunVersion?: string;
  commit?: string | null;
  commitDate?: string | null;
  testFiles?: number;
  totals?: { deno: z.infer<typeof Totals>; buno: z.infer<typeof Totals> };
  regressions?: number;
  missingInBuno?: number;
  bunoOnlyPasses?: number;
  groups?: {
    dir: string;
    installError?: string;
    prepareError?: string;
    deno: { passed: number; error?: string; timedOut?: boolean };
    buno: { error?: string; timedOut?: boolean };
    regressions: { file: string; name: string; message: string }[];
    missingInBuno: { file: string; name: string; message: string }[];
    tests?: TestRecord[];
  }[];
}

/** Every test of a report, one JSON line each, with its project directory. */
export function testLines(report: ScriptReport | undefined): string[] {
  return (report?.groups ?? []).flatMap((g) => (g.tests ?? []).map((t) => JSON.stringify({ dir: g.dir, ...t })));
}

const ZERO = { passed: 0, failed: 0, skipped: 0 };

/** Turns one script run into a result's outcome and figures. */
export function classify(
  report: ScriptReport | undefined,
  exit: { code: number | null; stderr: string; aborted: boolean },
): Omit<Result, "repo" | "extensions" | "codeTag" | "durationMs" | "checkedAt"> {
  const base = {
    commit: report?.commit ?? null,
    commitDate: report?.commitDate ?? null,
    error: null as string | null,
    testFiles: report?.testFiles ?? 0,
    groups: report?.groups?.length ?? 0,
    sandbox: report?.sandbox ?? null,
    denoVersion: report?.denoVersion ?? null,
    bunVersion: report?.bunVersion ?? null,
    deno: report?.totals?.deno ?? ZERO,
    buno: report?.totals?.buno ?? ZERO,
    regressions: report?.regressions ?? 0,
    missingInBuno: report?.missingInBuno ?? 0,
    bunoOnlyPasses: report?.bunoOnlyPasses ?? 0,
    details: [] as Result["details"],
    testsData: null as string | null,
    groupErrors: [] as Result["groupErrors"],
  };
  if (exit.aborted) return { ...base, outcome: "timeout", error: "repo test run timed out" };
  if (!report) {
    const tail = exit.stderr.trim().split("\n").slice(-20).join("\n");
    return { ...base, outcome: "crash", error: truncate(tail || `exit ${exit.code} with no report`) };
  }
  for (const g of report.groups ?? []) {
    for (const r of g.regressions) base.details.push({ dir: g.dir, ...r, kind: "failed" });
    for (const r of g.missingInBuno) base.details.push({ dir: g.dir, ...r, kind: "missing" });
    for (const t of g.tests ?? []) {
      // Extra copies are not tests of their own (compare() leaves them out too).
      if (t.repeat || (t.deno !== "skipped" && t.buno !== "skipped")) continue;
      const message = `deno: ${t.deno ?? "not reported"}, buno: ${t.buno ?? "not reported"}`;
      base.details.push({ dir: g.dir, file: t.file, name: t.name, message, kind: "skipped" });
    }
    // The script already caps these at 4000 characters.
    if (g.installError) base.groupErrors.push({ dir: g.dir, phase: "install", error: g.installError });
    if (g.prepareError) base.groupErrors.push({ dir: g.dir, phase: "prepare", error: g.prepareError });
    if (g.deno.error) base.groupErrors.push({ dir: g.dir, phase: g.deno.timedOut ? "deno-timeout" : "deno", error: g.deno.error });
    if (g.buno.error) base.groupErrors.push({ dir: g.dir, phase: g.buno.timedOut ? "buno-timeout" : "buno", error: g.buno.error });
  }
  if (report.error) {
    const clone = /git clone failed|Not an https/.test(report.error);
    return { ...base, outcome: clone ? "clone-failed" : "error", error: truncate(report.error) };
  }
  if (base.testFiles === 0) return { ...base, outcome: "no-tests" };
  if (base.regressions + base.missingInBuno > 0) return { ...base, outcome: "regressions" };
  if (base.deno.passed === 0) return { ...base, outcome: "baseline-failed" };
  return { ...base, outcome: "match" };
}

export const behavior = {
  type: "@buno/repo-tests",
  version: "2026.12.11.1",
  globalArguments: z.object({}),
  resources: {
    catalog: {
      description: "The verified source repositories of every published extension",
      schema: CatalogSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    result: {
      description: "One repository's tests under Deno and under buno",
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
  files: {
    tests: {
      description: "Every test of one repository run, one JSON line each: dir, file, name, deno and buno outcomes, failure messages",
      contentType: "application/x-ndjson",
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    list: {
      description: "List the verified source repositories of every published extension, with their HEAD commits",
      arguments: z.object({
        channel: z.enum(["stable", "rc", "beta"]).default("stable"),
        limit: z.number().int().positive().optional().describe("Keep only the first N repositories (by URL)"),
      }),
      execute: async (args: { channel: string; limit?: number }, context: Context) => {
        const extensions = await searchRegistry(args.channel, { cwd: context.repoDir, signal: context.signal });
        const byRepo = new Map<string, string[]>();
        let withRepo = 0;
        for (const e of extensions) {
          const url = (e.repositoryVerified ? (e.repositoryVerifiedUrl ?? e.repository) : null) as string | null;
          if (!url || !ALLOWED_REPO.test(url)) continue;
          withRepo++;
          const repo = url.replace(/\.git$/, "").replace(/\/+$/, "");
          byRepo.set(repo, [...(byRepo.get(repo) ?? []), String(e.name)]);
        }
        let repos = [...byRepo.keys()].sort();
        if (args.limit !== undefined) repos = repos.slice(0, args.limit);
        // Each repository's HEAD now, so a re-run can skip unchanged ones.
        const heads = await mapLimit(repos, 16, async (repo) => {
          const r = await run("git", ["ls-remote", "--", repo, "HEAD"], {
            cwd: context.repoDir,
            signal: context.signal,
            env: { GIT_TERMINAL_PROMPT: "0" },
          });
          return r.code === 0 ? (r.stdout.split(/\s/)[0] ?? "") : "";
        });
        context.logger.info("Listed {repos} repositories for {extensions} extensions", {
          repos: repos.length,
          extensions: withRepo,
        });
        const handle = await context.writeResource("catalog", "catalog", {
          channel: args.channel,
          extensionsListed: extensions.length,
          extensionsWithRepo: withRepo,
          codeTag: await codeTag(context.repoDir, CODE_PATHS, context.signal),
          listedAt: new Date().toISOString(),
          repos: repos.map((repo, i) => ({
            repo,
            slug: repoSlug(repo),
            instance: instanceName("repo-tests-", repoSlug(repo)),
            headCommit: heads[i]!,
            extensions: byRepo.get(repo)!,
          })),
        });
        return { dataHandles: [handle] };
      },
    },

    test: {
      description: "Run one repository's tests under Deno and under buno and compare them",
      arguments: z.object({
        repo: z.string().describe("https GitHub or Codeberg repository URL"),
        extensions: z.array(z.string()).default([]),
        codeTag: z.string().default(""),
        timeoutSeconds: z.number().int().positive().default(1800),
        groupTimeoutSeconds: z.number().int().positive().default(300),
      }),
      execute: async (
        args: { repo: string; extensions: string[]; codeTag: string; timeoutSeconds: number; groupTimeoutSeconds: number },
        context: Context,
      ) => {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(args.timeoutSeconds * 1000)]);
        // A temporary directory per run (the script clones and caches under
        // TMPDIR), removed afterwards whatever happened.
        const work = await Deno.makeTempDir({ prefix: WORK_PREFIX });
        const started = performance.now();
        let exit: Awaited<ReturnType<typeof runGroup>>;
        try {
          exit = await runGroup(
            "bun",
            [SCRIPT, args.repo, "--json", "--group-timeout", String(args.groupTimeoutSeconds)],
            {
              cwd: context.repoDir,
              signal,
              env: { TMPDIR: work, TMP: work, TEMP: work, BUNO_REPO_TESTS_DENO_DIR: denoDir(context.repoDir) },
            },
          );
        } finally {
          await Deno.remove(work, { recursive: true }).catch(() => {});
        }
        if (context.signal.aborted) throw new Error("cancelled");
        let report: ScriptReport | undefined;
        try {
          report = exit.stdout.trim() ? JSON.parse(exit.stdout.trim().split("\n").at(-1)!) as ScriptReport : undefined;
        } catch {
          report = undefined;
        }
        const result: Result = {
          repo: args.repo,
          extensions: args.extensions,
          codeTag: args.codeTag,
          ...classify(report, exit),
          durationMs: Math.round(performance.now() - started),
          checkedAt: new Date().toISOString(),
        };
        const handles = [];
        const lines = testLines(report);
        if (lines.length > 0) {
          // The result is the run's record: a tests file that cannot be written
          // must not lose it (the result then says there is no tests file).
          const name = testsName(repoSlug(args.repo));
          try {
            handles.push(await context.createFileWriter("tests", name).writeText(`${lines.join("\n")}\n`));
            result.testsData = name;
          } catch (err) {
            context.logger.info("{repo}: could not write the tests file: {error}", { repo: args.repo, error: String(err) });
          }
        }
        context.logger.info("{repo}: {outcome} (deno {dp} passed, buno {bp} passed, {reg} regressions)", {
          repo: args.repo,
          outcome: result.outcome,
          dp: result.deno.passed,
          bp: result.buno.passed,
          reg: result.regressions + result.missingInBuno,
        });
        handles.push(await context.writeResource("result", repoSlug(args.repo), result));
        return { dataHandles: handles };
      },
    },

    summarize: {
      description: "Total every recorded result",
      arguments: z.object({
        codeTag: z.string().default("").describe("Only results from this code tag (default: all)"),
      }),
      execute: async (args: { codeTag: string }, context: Context) => {
        const records = await context.queryData(`modelType == "${context.modelType}" && specName == "result"`) as {
          attributes: Result;
        }[];
        // The newest result per repository (each run uses its own behavior instance).
        const newest = new Map<string, Result>();
        for (const { attributes: r } of records) {
          if (args.codeTag && r.codeTag !== args.codeTag) continue;
          const seen = newest.get(r.repo);
          if (!seen || r.checkedAt > seen.checkedAt) newest.set(r.repo, r);
        }
        const results = [...newest.values()];
        const byOutcome: Record<string, number> = {};
        const deno = { ...ZERO };
        const buno = { ...ZERO };
        let regressions = 0;
        let missingInBuno = 0;
        const patterns = new Map<string, { tests: number; repos: Set<string> }>();
        for (const r of results) {
          byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
          for (const k of ["passed", "failed", "skipped"] as const) {
            deno[k] += r.deno[k];
            buno[k] += r.buno[k];
          }
          regressions += r.regressions;
          missingInBuno += r.missingInBuno;
          for (const d of r.details) {
            if (d.kind === "skipped") continue;
            const p = d.kind === "missing" ? `(not run under buno) ${d.message}` : errorPattern(d.message || "(no message)");
            const entry = patterns.get(p) ?? { tests: 0, repos: new Set<string>() };
            entry.tests++;
            entry.repos.add(r.repo);
            patterns.set(p, entry);
          }
        }
        const handle = await context.writeResource("summary", "summary", {
          codeTag: args.codeTag || "all",
          repos: results.length,
          byOutcome,
          deno,
          buno,
          regressions,
          missingInBuno,
          topRegressions: [...patterns]
            .map(([pattern, v]) => ({ pattern, tests: v.tests, repos: [...v.repos].sort().slice(0, 10) }))
            .sort((a, b) => b.tests - a.tests)
            .slice(0, 40),
          regressing: results
            .filter((r) => r.regressions + r.missingInBuno > 0)
            .map((r) => ({ repo: r.repo, regressions: r.regressions, missingInBuno: r.missingInBuno }))
            .sort((a, b) => b.regressions + b.missingInBuno - (a.regressions + a.missingInBuno)),
          summarizedAt: new Date().toISOString(),
        });
        context.logger.info("Summarized {repos} repositories", { repos: results.length });
        return { dataHandles: [handle] };
      },
    },

    cleanup: {
      description: "Remove the shared Deno cache and work directories killed runs left behind",
      arguments: z.object({
        minAgeMinutes: z.number().int().nonnegative().default(120)
          .describe("Only remove leftover work directories older than this, so running tests keep theirs"),
      }),
      execute: async (args: { minAgeMinutes: number }, context: Context) => {
        const r = await cleanup([`${context.repoDir}/.cache/repo-tests`], [WORK_PREFIX], args.minAgeMinutes * 60_000);
        context.logger.info("Removed {removed} leftovers, kept {kept} that may belong to running tests", {
          removed: r.removed.length,
          kept: r.kept,
        });
        const handle = await context.writeResource("cleanup", "cleanup", { ...r, cleanedAt: new Date().toISOString() });
        return { dataHandles: [handle] };
      },
    },
  },
};
