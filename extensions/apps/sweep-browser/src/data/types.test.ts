import { expect, test } from "bun:test";
import registry from "./fixtures/registry-results.json";
import repos from "./fixtures/repo-results.json";
import { toExtensionResult, toRepoResult, toTestRow } from "./types.ts";

test("registry records of every outcome read back", () => {
  const results = registry.map(toExtensionResult);
  expect(results.every((r) => r !== null)).toBe(true);
  expect(results.map((r) => r!.outcome).sort()).toEqual(["load-failed", "no-entries", "ok", "pull-failed", "timeout"]);
  const ok = results.find((r) => r!.outcome === "ok")!;
  expect(ok.instance).toBe("registry-sweep-4chems--chemonym");
  expect(ok.dataName).toBe("4chems--chemonym");
  expect(ok.tag).toBe("12880cafd1cb");
  expect(ok.loaded.length).toBeGreaterThan(0);
});

test("an old repo record reads with its fields missing, and says its details are capped", () => {
  const old = toRepoResult(repos[0]!)!;
  expect(old.sandbox).toBeNull();
  expect(old.testsData).toBeNull();
  expect(old.detailsComplete).toBe(false);
  expect(old.missingInBuno).toBe(406);
  expect(old.details).toHaveLength(50);
});

test("a new repo record carries the environment, skips and its tests file", () => {
  const r = toRepoResult(repos[1]!)!;
  expect(r.sandbox).toBe("bwrap");
  expect(r.denoVersion).toBe("2.9.9");
  expect(r.detailsComplete).toBe(true);
  expect(r.testsData).toBe("tests-github_com--sntxrr--swamp-restic");
  expect(r.details.map((d) => d.kind)).toEqual(["skipped"]);
});

test("records of another shape are refused, not guessed", () => {
  expect(toExtensionResult({ name: "x", modelName: "m", createdAt: "", content: { repo: "r" } })).toBeNull();
  expect(toRepoResult({ name: "x", modelName: "m", createdAt: "", content: "text" })).toBeNull();
  expect(toTestRow({ file: "a", name: "b", deno: "exploded", buno: null })).toBeNull();
  expect(toTestRow({ file: "a", name: "b", deno: "passed" })).toEqual({ dir: ".", file: "a", name: "b", deno: "passed", buno: null });
});

test("attributes stand in when a record has no content", () => {
  const r = toExtensionResult({ name: "n", modelName: "m", createdAt: "t", attributes: { extension: "@a/b", outcome: "ok" } });
  expect(r?.extension).toBe("@a/b");
  expect(r?.failures).toEqual([]);
});
