import { expect, test } from "bun:test";
import { diffRepos, diffResults } from "./compare.ts";
import type { Detail, RepoResult } from "./types.ts";

test("outcome changes, additions and removals are told apart", () => {
  const a = [{ k: "x", outcome: "ok" }, { k: "y", outcome: "load-failed" }, { k: "z", outcome: "ok" }];
  const b = [{ k: "x", outcome: "ok" }, { k: "y", outcome: "ok" }, { k: "w", outcome: "ok" }];
  const d = diffResults(a, b, (t) => t.k);
  expect(d.changed.map((c) => c.key)).toEqual(["y"]);
  expect(d.added.map((c) => c.key)).toEqual(["w"]);
  expect(d.removed.map((c) => c.key)).toEqual(["z"]);
  expect(d.unchanged).toBe(1);
});

const detail = (name: string, kind = "failed"): Detail => ({ dir: ".", file: "a_test.ts", name, message: "", kind });
const repo = (r: Partial<RepoResult> & { repo: string }): RepoResult => ({
  dataName: r.repo,
  instance: "i",
  createdAt: "",
  extensions: [],
  commit: null,
  commitDate: null,
  tag: "",
  outcome: "regressions",
  error: null,
  testFiles: 1,
  groups: 1,
  sandbox: null,
  denoVersion: null,
  bunVersion: null,
  deno: { passed: 0, failed: 0, skipped: 0 },
  buno: { passed: 0, failed: 0, skipped: 0 },
  regressions: 0,
  missingInBuno: 0,
  bunoOnlyPasses: 0,
  details: [],
  detailsComplete: true,
  testsData: null,
  groupErrors: [],
  durationMs: 0,
  checkedAt: "",
  ...r,
});

test("test-level changes: new, fixed, and a kind change counts as new but not fixed", () => {
  const before = [repo({ repo: "r", regressions: 2, details: [detail("t1"), detail("t2"), detail("t3", "missing")], missingInBuno: 1 })];
  const after = [repo({ repo: "r", regressions: 2, details: [detail("t1"), detail("t3"), detail("t4"), detail("s", "skipped")] })];
  const d = diffRepos(before, after);
  expect(d.newProblems.map((p) => p.name).sort()).toEqual(["t3", "t4"]);
  expect(d.fixed.map((p) => p.name).sort()).toEqual(["t2"]);
  expect(d.regressionsDelta).toBe(0);
  expect(d.missingDelta).toBe(-1);
  expect(d.partial).toEqual([]);
});

test("capped older runs are flagged, and removed repositories count in the totals", () => {
  const before = [repo({ repo: "r", detailsComplete: false }), repo({ repo: "gone", regressions: 5, missingInBuno: 2 })];
  const after = [repo({ repo: "r", regressions: 1 })];
  const d = diffRepos(before, after);
  expect(d.partial).toEqual(["r"]);
  expect(d.regressionsDelta).toBe(1 - 5);
  expect(d.missingDelta).toBe(-2);
  expect(d.removed.map((c) => c.key)).toEqual(["gone"]);
});

test("a run without a test report is not compared test by test", () => {
  const before = [repo({ repo: "r", regressions: 1, details: [detail("t1")] })];
  const after = [repo({ repo: "r", outcome: "crash" })];
  const d = diffRepos(before, after);
  expect(d.fixed).toEqual([]);
  expect(d.unreported).toEqual(["r"]);
  // Nor counted in the deltas: the crash fixed nothing.
  expect(d.regressionsDelta).toBe(0);
  expect(diffRepos(after, before).regressionsDelta).toBe(0);
});

test("a test name repeated in a file pairs by occurrence", () => {
  const before = [repo({ repo: "r", regressions: 2, details: [detail("gen"), detail("gen")] })];
  const after = [repo({ repo: "r", regressions: 1, details: [detail("gen")] })];
  const d = diffRepos(before, after);
  expect(d.fixed.map((p) => p.name)).toEqual(["gen"]);
  expect(d.newProblems).toEqual([]);
});
