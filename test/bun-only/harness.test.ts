import { describe, expect, test } from "bun:test";
import { validateManifest } from "../../conformance/manifest.ts";
import { parseJUnit } from "../../scripts/lib/junit.ts";
import { testName, triageFile } from "../../scripts/lib/triage.ts";

describe("parseJUnit", () => {
  test("reads deno-style reports (file in classname)", () => {
    const xml = `<testsuites><testsuite name="./a_test.ts" tests="3">
      <testcase name="ok" classname="./a_test.ts" time="0"></testcase>
      <testcase name="ign" classname="./a_test.ts"><skipped/></testcase>
      <testcase name="q &quot;x&quot; &amp; &lt;y&gt;" classname="./a_test.ts"><failure message="Uncaught Error: boom">...</failure></testcase>
    </testsuite></testsuites>`;
    expect(parseJUnit(xml, "classname")).toEqual([
      { file: "a_test.ts", name: "ok", outcome: "passed", message: undefined },
      { file: "a_test.ts", name: "ign", outcome: "skipped", message: undefined },
      { file: "a_test.ts", name: 'q "x" & <y>', outcome: "failed", message: "Uncaught Error: boom" },
    ]);
  });

  test("reads bun-style reports (file attribute, self-closing cases)", () => {
    const xml = `<testsuites><testsuite name="t/b_test.ts" file="t/b_test.ts" tests="2">
      <testcase name="a" classname="" file="t/b_test.ts" line="1" />
      <testcase name="b" classname="" file="t\\b_test.ts"><skipped /></testcase>
    </testsuite></testsuites>`;
    expect(parseJUnit(xml, "file").map((c) => [c.file, c.name, c.outcome])).toEqual([
      ["t/b_test.ts", "a", "passed"],
      ["t/b_test.ts", "b", "skipped"],
    ]);
  });

  test("keeps cases after nested describe suites", () => {
    const xml = `<testsuites><testsuite name="a.test.ts" file="a.test.ts">
      <testcase name="first" classname="" file="a.test.ts" />
      <testsuite name="outer" file="a.test.ts" line="3">
        <testsuite name="inner" file="a.test.ts" line="4">
          <testcase name="in1" classname="inner &gt; outer" file="a.test.ts" />
        </testsuite>
        <testcase name="after-inner" classname="outer"><failure message="boom" /></testcase>
      </testsuite>
      <testcase name="last" classname="" file="a.test.ts" />
    </testsuite></testsuites>`;
    expect(parseJUnit(xml, "file").map((c) => [c.file, c.name, c.outcome])).toEqual([
      ["a.test.ts", "first", "passed"],
      ["a.test.ts", "in1", "passed"],
      ["a.test.ts", "after-inner", "failed"],
      ["a.test.ts", "last", "passed"],
    ]);
  });
});

describe("triage", () => {
  test("extracts test names from every call form", () => {
    expect(testName(`"plain", () => {}`)).toBe("plain");
    expect(testName(`function named() {}`)).toBe("named");
    expect(testName(`async function named2() {}`)).toBe("named2");
    expect(testName(`{ permissions: { read: true } }, function viaFn() {}`)).toBe("viaFn");
    expect(testName(`{ name: "fromDef", fn() {} }`)).toBe("fromDef");
    expect(testName(`{ ignore: true, fn: function inner() {} }`)).toBe("inner");
  });

  test("flags denied permissions and NotCapable, not grants", () => {
    const src = `
      Deno.test({ permissions: { read: true } }, function grantOnly() {});
      Deno.test({ permissions: { write: false } }, function deniesWrite() {});
      Deno.test({ permissions: "none" }, async function noneAtAll() {});
      Deno.test("mentions", () => { assertThrows(() => x(), Deno.errors.NotCapable); });
      Deno.test({ permissions: { read: true } }, function stringsAreSkipped() { const s = "write: false ) }"; });
      // Deno.test({ permissions: { net: false } }, function commented() {});
    `;
    const hits = triageFile(src);
    expect(hits.map((h) => [h.name, h.reasons])).toEqual([
      ["deniesWrite", ["denies write"]],
      ["noneAtAll", ['permissions: "none"']],
      ["mentions", ["mentions NotCapable"]],
    ]);
  });

  test("regex literals with quotes or comment markers do not hide later tests", () => {
    const src = `
      Deno.test(function a() { assertThrows(() => f(), Error, /can't/); });
      Deno.test(function b() { Deno.readDirSync('src/*'); const r = /\\/*x/; const n = 4 / 2; });
      Deno.test({ permissions: { write: false } }, function deniesWrite() {});
      /** docs */
      Deno.test({ permissions: { run: false } }, function deniesRun() {});
    `;
    expect(triageFile(src).map((h) => [h.name, h.reasons])).toEqual([
      ["deniesWrite", ["denies write"]],
      ["deniesRun", ["denies run"]],
    ]);
  });
});

describe("manifest", () => {
  test("validates tags and statuses", () => {
    const ok = {
      deno: "v2.9.8",
      repository: "x",
      fixtures: [],
      files: { "a_test.ts": { subsystem: "s", phase: 0, tests: { t: { status: "skip", tag: "hang" } } } },
    };
    expect(validateManifest(ok as never)).toEqual([]);
    const bad = {
      ...ok,
      files: {
        "a.ts": { subsystem: "s", phase: 0, filter: "(", tests: { t: { status: "skip", tag: "inspect-format" } } },
      },
    };
    expect(validateManifest(bad as never)).toEqual([
      "a.ts: not a *_test.ts file",
      "a.ts: invalid filter (",
      "a.ts › t: bad skip tag inspect-format",
    ]);
  });
});
