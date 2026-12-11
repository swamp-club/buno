/**
 * The shapes the @buno/registry-sweep and @buno/repo-tests behaviors write
 * (extensions/behaviors/registry_sweep.ts and repo_tests.ts), read
 * defensively: an older version of a behavior may have written fewer fields.
 */

export const REGISTRY_TYPE = "@buno/registry-sweep";
export const REPO_TYPE = "@buno/repo-tests";

export type Workflow = "registry" | "repos";

export const WORKFLOWS: Record<Workflow, { type: string; name: string; tagField: string; label: string }> = {
  registry: { type: REGISTRY_TYPE, name: "registry-sweep", tagField: "bunoCommit", label: "Extension check" },
  repos: { type: REPO_TYPE, name: "repo-tests", tagField: "codeTag", label: "Repository tests" },
};

export type Outcome = "passed" | "failed" | "skipped";

export interface Totals {
  passed: number;
  failed: number;
  skipped: number;
}

export interface ExtensionResult {
  /** The data name (the extension's slug) and the behavior instance that wrote it. */
  dataName: string;
  instance: string;
  createdAt: string;
  extension: string;
  extensionVersion: string;
  tag: string;
  outcome: string;
  failedStage: string | null;
  error: string | null;
  failures: { label: string; stage: string; error: string }[];
  loaded: { kind: string; exportedType: string; methods: number; bundleBytes: number }[];
  exitCode: number | null;
  durationMs: number;
  checkedAt: string;
}

export interface Detail {
  dir: string;
  file: string;
  name: string;
  message: string;
  /** "failed" (a regression), "missing" (buno did not report it) or "skipped". */
  kind: string;
}

export interface RepoResult {
  dataName: string;
  instance: string;
  createdAt: string;
  repo: string;
  extensions: string[];
  commit: string | null;
  commitDate: string | null;
  tag: string;
  outcome: string;
  error: string | null;
  testFiles: number;
  groups: number;
  /** Null when the run predates these fields. */
  sandbox: string | null;
  denoVersion: string | null;
  bunVersion: string | null;
  deno: Totals;
  buno: Totals;
  regressions: number;
  missingInBuno: number;
  bunoOnlyPasses: number;
  details: Detail[];
  /** True when details hold every regression, missing and skipped test (runs from 22a97cf on). */
  detailsComplete: boolean;
  /** The data name of the run's `tests` file; null when the run did not write one. */
  testsData: string | null;
  groupErrors: { dir: string; phase: string; error: string }[];
  durationMs: number;
  checkedAt: string;
}

export interface TestRow {
  dir: string;
  file: string;
  name: string;
  deno: Outcome | null;
  buno: Outcome | null;
  denoMessage?: string;
  bunoMessage?: string;
  /** An extra copy of a name the other runtime reported fewer times, not a missing test. */
  repeat?: true;
}

/** The fields of a data.query record this app reads. */
export interface RecordLike {
  name: string;
  modelName: string;
  createdAt: string;
  version?: number;
  content?: unknown;
  attributes?: Record<string, unknown>;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A record's written JSON: `content` from a query, `attributes` where content is absent. */
export function body(r: RecordLike): Obj | null {
  if (isObj(r.content)) return r.content;
  if (isObj(r.attributes)) return r.attributes;
  return null;
}

function totals(v: unknown): Totals {
  const o = isObj(v) ? v : {};
  return { passed: num(o.passed), failed: num(o.failed), skipped: num(o.skipped) };
}

export function toExtensionResult(r: RecordLike): ExtensionResult | null {
  const b = body(r);
  if (!b || typeof b.extension !== "string") return null;
  return {
    dataName: r.name,
    instance: r.modelName,
    createdAt: r.createdAt,
    extension: b.extension,
    extensionVersion: str(b.extensionVersion),
    tag: str(b.bunoCommit),
    outcome: str(b.outcome, "unknown"),
    failedStage: strOrNull(b.failedStage),
    error: strOrNull(b.error),
    failures: arr(b.failures).filter(isObj).map((f) => ({ label: str(f.label), stage: str(f.stage), error: str(f.error) })),
    loaded: arr(b.loaded).filter(isObj).map((l) => ({
      kind: str(l.kind),
      exportedType: str(l.exportedType),
      methods: num(l.methods),
      bundleBytes: num(l.bundleBytes),
    })),
    exitCode: numOrNull(b.exitCode),
    durationMs: num(b.durationMs),
    checkedAt: str(b.checkedAt, r.createdAt),
  };
}

export function toRepoResult(r: RecordLike): RepoResult | null {
  const b = body(r);
  if (!b || typeof b.repo !== "string") return null;
  const details = arr(b.details).filter(isObj).map((d) => ({
    dir: str(d.dir, "."),
    file: str(d.file),
    name: str(d.name),
    message: str(d.message),
    kind: str(d.kind),
  }));
  return {
    dataName: r.name,
    instance: r.modelName,
    createdAt: r.createdAt,
    repo: b.repo,
    extensions: arr(b.extensions).filter((e): e is string => typeof e === "string"),
    commit: strOrNull(b.commit),
    commitDate: strOrNull(b.commitDate),
    tag: str(b.codeTag),
    outcome: str(b.outcome, "unknown"),
    error: strOrNull(b.error),
    testFiles: num(b.testFiles),
    groups: num(b.groups),
    sandbox: strOrNull(b.sandbox),
    denoVersion: strOrNull(b.denoVersion),
    bunVersion: strOrNull(b.bunVersion),
    deno: totals(b.deno),
    buno: totals(b.buno),
    regressions: num(b.regressions),
    missingInBuno: num(b.missingInBuno),
    bunoOnlyPasses: num(b.bunoOnlyPasses),
    details,
    // Runs that record skips (22a97cf on) also record every regression and missing test.
    detailsComplete: "testsData" in b,
    testsData: strOrNull(b.testsData),
    groupErrors: arr(b.groupErrors).filter(isObj).map((g) => ({ dir: str(g.dir), phase: str(g.phase), error: str(g.error) })),
    durationMs: num(b.durationMs),
    checkedAt: str(b.checkedAt, r.createdAt),
  };
}

const OUTCOMES: readonly (Outcome | null)[] = ["passed", "failed", "skipped", null];

/** One line of a `tests` file, or null when it is not one. */
export function toTestRow(v: unknown): TestRow | null {
  if (!isObj(v) || typeof v.file !== "string" || typeof v.name !== "string") return null;
  const deno = (v.deno ?? null) as Outcome | null;
  const buno = (v.buno ?? null) as Outcome | null;
  if (!OUTCOMES.includes(deno) || !OUTCOMES.includes(buno)) return null;
  const row: TestRow = { dir: str(v.dir, "."), file: v.file, name: v.name, deno, buno };
  if (typeof v.denoMessage === "string") row.denoMessage = v.denoMessage;
  if (typeof v.bunoMessage === "string") row.bunoMessage = v.bunoMessage;
  if (v.repeat === true) row.repeat = true;
  return row;
}
