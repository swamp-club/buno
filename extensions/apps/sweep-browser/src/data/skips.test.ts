import { expect, test } from "bun:test";
import repos from "./fixtures/repo-results.json";
import { parseSkipMessage, skipReport } from "./skips.ts";
import { toRepoResult } from "./types.ts";

test("skip messages split into each runtime's outcome", () => {
  expect(parseSkipMessage("deno: skipped, buno: not reported")).toEqual({ deno: "skipped", buno: "not reported" });
  expect(parseSkipMessage("garbled")).toEqual({ deno: "?", buno: "?" });
});

test("totals come from run counts; names only from runs that record them", () => {
  const results = repos.map((r) => toRepoResult(r)!);
  const report = skipReport(results);
  expect(report.denoSkipped).toBe(5 + 1);
  expect(report.bunoSkipped).toBe(5 + 1);
  expect(report.unrecorded).toBe(1);
  const restic = report.repos.find((r) => r.repo.endsWith("swamp-restic"))!;
  expect(restic).toMatchObject({ recorded: true, both: 1, denoOnly: 0, bunoOnly: 0 });
  // Most skips first.
  expect(report.repos[0]!.repo).toEndWith("puddleworks-capture");
});
