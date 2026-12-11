import { expect, test } from "bun:test";
import { contentText, filterTests, pageOf, parseTests, pickFileVersion, PRESETS, presetCounts } from "./tests.ts";
import type { TestRow } from "./types.ts";

const fixture = await Bun.file(new URL("./fixtures/tests.ndjson", import.meta.url)).text();

test("a real tests file parses line by line", () => {
  const { rows, bad } = parseTests(fixture);
  expect(bad).toBe(0);
  expect(rows).toHaveLength(6);
  expect(rows.filter((r) => r.deno === "skipped" && r.buno === "skipped")).toHaveLength(1);
});

test("bad lines are counted and left out", () => {
  const { rows, bad } = parseTests('{"file":"a","name":"x","deno":"passed","buno":"passed"}\nnot json\n{"nope":1}\n\n');
  expect(rows).toHaveLength(1);
  expect(bad).toBe(2);
});

test("base64 content decodes as UTF-8", () => {
  const text = '{"name":"ünïcode"}\n';
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  expect(contentText(b64, "base64")).toBe(text);
  expect(contentText(text, "utf-8")).toBe(text);
  expect(contentText(undefined, undefined)).toBe("");
});

const row = (deno: TestRow["deno"], buno: TestRow["buno"], name = `${deno}-${buno}`): TestRow => ({ dir: ".", file: "a_test.ts", name, deno, buno });
const rows = [
  row("passed", "passed"),
  row("passed", "failed"),
  row("passed", null),
  row("failed", "passed"),
  row("skipped", "skipped"),
  row(null, "skipped"),
  row("failed", "failed"),
];

test("presets pick the rows their labels promise", () => {
  const counts = presetCounts(rows);
  expect(counts).toEqual({ all: 7, regressions: 1, missing: 1, bunoOnly: 1, skipped: 2, failing: 1 });
  expect(filterTests(rows, PRESETS.missing).map((r) => r.name)).toEqual(["passed-null"]);
});

test("an extra copy of a reported name is not counted as missing", () => {
  const extra: TestRow = { ...row("passed", null, "twice"), repeat: true };
  expect(filterTests([...rows, extra], PRESETS.missing).map((r) => r.name)).toEqual(["passed-null"]);
  expect(filterTests([...rows, extra], PRESETS.all)).toHaveLength(8);
  const { rows: parsed } = parseTests('{"file":"a","name":"x","deno":"passed","buno":null,"repeat":true}\n');
  expect(parsed[0].repeat).toBe(true);
});

test("text filter matches file, name and folder, ignoring case", () => {
  expect(filterTests(rows, { deno: "any", buno: "any", text: "PASSED-FAILED" })).toHaveLength(1);
  expect(filterTests(rows, { deno: "any", buno: "any", text: "a_test" })).toHaveLength(7);
});

test("pages clamp to the range", () => {
  const r = Array.from({ length: 450 }, (_, i) => i);
  expect(pageOf(r, 0, 200).pages).toBe(3);
  expect(pageOf(r, 9, 200)).toMatchObject({ page: 2, rows: r.slice(400) });
  expect(pageOf([], 0, 200)).toEqual({ rows: [], page: 0, pages: 1 });
});

test("the tests file version is the newest written by the result's run", () => {
  const versions = [
    { version: 1, at: "2026-12-11T01:00:00.000Z" },
    { version: 2, at: "2026-12-11T15:00:59.000Z" },
    { version: 3, at: "2026-12-12T09:00:00.000Z" },
  ];
  expect(pickFileVersion(versions, "2026-12-11T15:00:59.043Z")).toBe(2);
  expect(pickFileVersion(versions, "2026-12-10T00:00:00.000Z")).toBeNull();
});
