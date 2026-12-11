import type { Detail, RepoResult } from "./types.ts";

export interface OutcomeChange<T> {
  key: string;
  before: T | null;
  after: T | null;
}

export interface Diff<T> {
  /** In both, with a different outcome. */
  changed: OutcomeChange<T>[];
  /** Only in the newer set. */
  added: OutcomeChange<T>[];
  /** Only in the older set. */
  removed: OutcomeChange<T>[];
  unchanged: number;
}

/** Items whose outcome changed between two result sets, and items only one set has. */
export function diffResults<T extends { outcome: string }>(before: T[], after: T[], key: (t: T) => string): Diff<T> {
  const a = new Map(before.map((t) => [key(t), t]));
  const b = new Map(after.map((t) => [key(t), t]));
  const out: Diff<T> = { changed: [], added: [], removed: [], unchanged: 0 };
  for (const [k, t] of b) {
    const old = a.get(k);
    if (!old) out.added.push({ key: k, before: null, after: t });
    else if (old.outcome !== t.outcome) out.changed.push({ key: k, before: old, after: t });
    else out.unchanged++;
  }
  for (const [k, t] of a) if (!b.has(k)) out.removed.push({ key: k, before: t, after: null });
  const byKey = (x: OutcomeChange<T>, y: OutcomeChange<T>) => x.key.localeCompare(y.key);
  out.changed.sort(byKey);
  out.added.sort(byKey);
  out.removed.sort(byKey);
  return out;
}

export interface RepoTestChange {
  repo: string;
  dir: string;
  file: string;
  name: string;
  kind: string;
  message: string;
}

export interface RepoDiff extends Diff<RepoResult> {
  /** Regressions and missing tests the newer run has and the older did not. */
  newProblems: RepoTestChange[];
  /** Regressions and missing tests the older run had and the newer does not. */
  fixed: RepoTestChange[];
  /**
   * Repositories where one run kept only its first 50 details (runs before
   * 22a97cf): a "new" problem there may have existed before unrecorded, and
   * a "fixed" one may still fail unrecorded.
   */
  partial: string[];
  regressionsDelta: number;
  missingDelta: number;
}

const testKey = (d: Detail) => `${d.dir}\0${d.file}\0${d.name}`;
const problems = (r: RepoResult) => r.details.filter((d) => d.kind === "failed" || d.kind === "missing");

/** The repository diff, with test-level changes for repositories in both sets. */
export function diffRepos(before: RepoResult[], after: RepoResult[]): RepoDiff {
  const base = diffResults(before, after, (r) => r.repo);
  const a = new Map(before.map((r) => [r.repo, r]));
  const newProblems: RepoTestChange[] = [];
  const fixed: RepoTestChange[] = [];
  const partial: string[] = [];
  let regressionsDelta = 0;
  let missingDelta = 0;
  for (const r of after) {
    const old = a.get(r.repo);
    regressionsDelta += r.regressions - (old?.regressions ?? 0);
    missingDelta += r.missingInBuno - (old?.missingInBuno ?? 0);
    if (!old) continue;
    if (!old.detailsComplete || !r.detailsComplete) partial.push(r.repo);
    const oldKeys = new Map(problems(old).map((d) => [testKey(d), d]));
    const newKeys = new Map(problems(r).map((d) => [testKey(d), d]));
    for (const [k, d] of newKeys) {
      const prev = oldKeys.get(k);
      if (!prev || prev.kind !== d.kind) newProblems.push({ repo: r.repo, ...d });
    }
    for (const [k, d] of oldKeys) {
      if (!newKeys.has(k)) fixed.push({ repo: r.repo, ...d });
    }
  }
  const b = new Set(after.map((r) => r.repo));
  for (const old of before) {
    if (b.has(old.repo)) continue;
    regressionsDelta -= old.regressions;
    missingDelta -= old.missingInBuno;
  }
  return { ...base, newProblems, fixed, partial: partial.sort(), regressionsDelta, missingDelta };
}

