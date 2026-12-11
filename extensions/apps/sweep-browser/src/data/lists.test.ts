import { expect, test } from "bun:test";
import registry from "./fixtures/registry-results.json";
import repos from "./fixtures/repo-results.json";
import { ANY, filterExtensions, filterRepos, sortExtensions, sortRepos } from "./lists.ts";
import { toExtensionResult, toRepoResult } from "./types.ts";

const ext = registry.map((r) => toExtensionResult(r)!);
const rep = repos.map((r) => toRepoResult(r)!);

test("extension filters combine", () => {
  expect(filterExtensions(ext, { outcome: ANY, stage: ANY, text: "" })).toHaveLength(5);
  expect(filterExtensions(ext, { outcome: "ok", stage: ANY, text: "" }).map((r) => r.extension)).toEqual(["@4chems/chemonym"]);
  expect(filterExtensions(ext, { outcome: ANY, stage: ANY, text: "THEMER" })).toHaveLength(1);
});

test("extension sort is stable by name on ties and honours direction", () => {
  const byTime = sortExtensions(ext, "durationMs", true);
  expect(byTime[0]!.durationMs).toBeGreaterThanOrEqual(byTime.at(-1)!.durationMs);
  expect(sortExtensions(ext, "extension", false).map((r) => r.extension)).toEqual([...ext.map((r) => r.extension)].sort());
});

test("repository filters and sorts", () => {
  expect(filterRepos(rep, { outcome: ANY, has: "regressions", text: "" }).map((r) => r.repo)).toEqual([
    "https://github.com/puddle-works/puddleworks-capture",
  ]);
  expect(filterRepos(rep, { outcome: ANY, has: "skips", text: "" })).toHaveLength(2);
  expect(sortRepos(rep, "problems", true)[0]!.repo).toEndWith("puddleworks-capture");
});
