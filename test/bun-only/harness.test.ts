import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateManifest } from "../../conformance/manifest.ts";
import { assignDenoOrigins, type JUnitCase, type JUnitOutcome, parseDenoTap, parseJUnit, parseStepReport } from "../../scripts/lib/junit.ts";
import { readAliasManifest } from "../../src/imports/mod.ts";
import { extensionSources, mergeCases, prepareSources, readBunoCases, readDenoCases } from "../../scripts/run-repo-tests.ts";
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

// Trimmed from `deno test --reporter=tap --junit-path` (Deno 2.9.9) over
// test/bun-only/fixtures/deno-origins.
const TAP = `TAP version 14
# ./bdd.fixture.ts
ok 1 - top deno test
# Subtest: outer
    ok 1 - one
    ok 2 - two
    ok 3 - inner
    1..3
ok 2 - outer
# ./helper_a.fixture.ts
ok 3 - shared name
# Subtest: a steps
    ok 1 - s \\# 1
    1..1
ok 4 - a steps
# ./helper_b.fixture.ts
ok 5 - shared name
ok 6 - shared name
# ./same_root_a.fixture.ts
# Subtest: same root
    ok 1 - only in a
    ok 2 - in both
    1..2
ok 7 - same root
# ./same_root_b.fixture.ts
# Subtest: same root
    ok 1 - only in b
    ok 2 - in both
    1..2
ok 8 - same root
# ./steps.fixture.ts
# Subtest: failing parent
    not ok 1 - bad
      ---
      {"message":"ok 99 - not a step","severity":"fail"}
      ...
    ok 2 - ign # SKIP
    1..2
not ok 9 - failing parent
  ---
  {"message":"1 test step failed.","severity":"fail"}
  ...
ok 10 - has \\# hash, \\\\ backslash # SKIP
1..10
`;

const XML = `<testsuites name="deno test">
  <testsuite name="./bdd.fixture.ts">
    <testcase name="top deno test" classname="./bdd.fixture.ts"></testcase>
    <testcase name="outer" classname="./bdd.fixture.ts"></testcase>
  </testsuite>
  <testsuite name="ext:cli/40_test.js">
    <testcase name="outer &gt; one" classname="ext:cli/40_test.js"></testcase>
    <testcase name="same root &gt; only in a" classname="ext:cli/40_test.js"></testcase>
    <testcase name="same root &gt; only in b" classname="ext:cli/40_test.js"></testcase>
  </testsuite>
  <testsuite name="./node_modules/@std/testing/_test_suite.ts">
    <testcase name="outer &gt; inner" classname="./node_modules/@std/testing/_test_suite.ts"></testcase>
    <testcase name="outer &gt; inner &gt; two" classname="./node_modules/@std/testing/_test_suite.ts"></testcase>
    <testcase name="same root &gt; in both" classname="./node_modules/@std/testing/_test_suite.ts"></testcase>
    <testcase name="same root &gt; in both" classname="./node_modules/@std/testing/_test_suite.ts"></testcase>
  </testsuite>
  <testsuite name="./_helper.ts">
    <testcase name="shared name" classname="./_helper.ts"></testcase>
    <testcase name="a steps" classname="./_helper.ts"></testcase>
    <testcase name="a steps &gt; s # 1" classname="./_helper.ts"></testcase>
    <testcase name="shared name" classname="./_helper.ts"></testcase>
  </testsuite>
  <testsuite name="./helper_b.fixture.ts">
    <testcase name="shared name" classname="./helper_b.fixture.ts"></testcase>
  </testsuite>
  <testsuite name="./same_root_a.fixture.ts"><testcase name="same root" classname="./same_root_a.fixture.ts"></testcase></testsuite>
  <testsuite name="./same_root_b.fixture.ts"><testcase name="same root" classname="./same_root_b.fixture.ts"></testcase></testsuite>
  <testsuite name="./steps.fixture.ts">
    <testcase name="failing parent" classname="./steps.fixture.ts"><failure message="1 test step failed">x</failure></testcase>
    <testcase name="failing parent &gt; bad" classname="./steps.fixture.ts"><failure message="Uncaught Error: boom">x</failure></testcase>
  </testsuite>
</testsuites>`;

const FIXTURE_FILES = new Set([
  "bdd.fixture.ts",
  "helper_a.fixture.ts",
  "helper_b.fixture.ts",
  "same_root_a.fixture.ts",
  "same_root_b.fixture.ts",
  "steps.fixture.ts",
]);
const keyed = (cases: JUnitCase[]) => cases.map((c) => `${c.file} :: ${c.name}`);
const inSet = (m: string) => FIXTURE_FILES.has(m.replace(/^\.\//, ""));
const origins = () => parseDenoTap(TAP, inSet).map((t) => ({ ...t, origin: t.origin.replace(/^\.\//, "") }));

describe("parseDenoTap", () => {
  test("reads each top-level test with its test file, outcome and steps", () => {
    const step = (name: string, outcome: JUnitOutcome = "passed") => ({ name, outcome });
    expect(parseDenoTap(TAP, inSet)).toEqual([
      { origin: "./bdd.fixture.ts", name: "top deno test", outcome: "passed", steps: [] },
      { origin: "./bdd.fixture.ts", name: "outer", outcome: "passed", steps: [step("one"), step("two"), step("inner")] },
      { origin: "./helper_a.fixture.ts", name: "shared name", outcome: "passed", steps: [] },
      { origin: "./helper_a.fixture.ts", name: "a steps", outcome: "passed", steps: [step("s # 1")] },
      { origin: "./helper_b.fixture.ts", name: "shared name", outcome: "passed", steps: [] },
      { origin: "./helper_b.fixture.ts", name: "shared name", outcome: "passed", steps: [] },
      { origin: "./same_root_a.fixture.ts", name: "same root", outcome: "passed", steps: [step("only in a"), step("in both")] },
      { origin: "./same_root_b.fixture.ts", name: "same root", outcome: "passed", steps: [step("only in b"), step("in both")] },
      {
        origin: "./steps.fixture.ts",
        name: "failing parent",
        outcome: "failed",
        steps: [step("bad", "failed"), step("ign", "skipped")],
      },
      { origin: "./steps.fixture.ts", name: "has # hash, \\ backslash", outcome: "skipped", steps: [] },
    ]);
  });

  test("ignores comments that are not test files and results out of sequence", () => {
    const tap = "TAP version 14\n# ./a_test.ts\nok 1 - a\n# not a module\nok 7 - stray\nok 2 - b\n";
    expect(parseDenoTap(tap, (m) => m === "./a_test.ts").map((t) => [t.origin, t.name])).toEqual([
      ["./a_test.ts", "a"],
      ["./a_test.ts", "b"],
    ]);
  });
});

describe("assignDenoOrigins", () => {
  test("files steps and helper-registered tests under the test file they ran for", () => {
    const cases = parseJUnit(XML, "classname");
    expect(keyed(assignDenoOrigins(cases, origins(), FIXTURE_FILES))).toEqual([
      "bdd.fixture.ts :: top deno test",
      "bdd.fixture.ts :: outer",
      "bdd.fixture.ts :: outer > one",
      "same_root_a.fixture.ts :: same root > only in a",
      "same_root_b.fixture.ts :: same root > only in b",
      "bdd.fixture.ts :: outer > inner",
      "bdd.fixture.ts :: outer > inner > two",
      "same_root_a.fixture.ts :: same root > in both",
      "same_root_b.fixture.ts :: same root > in both",
      // helper_b's own "shared name" is claimed first, so the helper's second copy is helper_b's other one.
      "helper_a.fixture.ts :: shared name",
      "helper_a.fixture.ts :: a steps",
      "helper_a.fixture.ts :: a steps > s # 1",
      "helper_b.fixture.ts :: shared name",
      "helper_b.fixture.ts :: shared name",
      "same_root_a.fixture.ts :: same root",
      "same_root_b.fixture.ts :: same root",
      "steps.fixture.ts :: failing parent",
      "steps.fixture.ts :: failing parent > bad",
    ]);
  });

  test("tells runs of one name apart by outcome and step path, not JUnit order across suites", () => {
    const place = (tap: string, cases: [string, string, JUnitOutcome][], files: string[]) =>
      assignDenoOrigins(
        cases.map(([file, name, outcome]) => ({ file, name, outcome })),
        parseDenoTap(`TAP version 14\n${tap}`).map((t) => ({ ...t, origin: t.origin.replace(/^\.\//, "") })),
        new Set(files),
      ).map((c) => `${c.file} :: ${c.name} :: ${c.outcome}`);

    // b: describe("api") { it("setup"); it("works") }; c: describe("api") { it("works") }, failing.
    // c's "works" is its describe's first step (ext:cli), b's is not (_test_suite).
    const firstStep = "# ./b.ts\n# Subtest: api\n    ok 1 - setup\n    ok 2 - works\n    1..2\nok 1 - api\n" +
      "# ./c.ts\n# Subtest: api\n    not ok 1 - works\n    1..1\nnot ok 2 - api\n";
    expect(place(firstStep, [
      ["b.ts", "api", "passed"],
      ["ext:cli/40_test.js", "api > setup", "passed"],
      ["ext:cli/40_test.js", "api > works", "failed"],
      ["_test_suite.ts", "api > works", "passed"],
      ["c.ts", "api", "failed"],
    ], ["b.ts", "c.ts"])).toEqual([
      "b.ts :: api :: passed",
      "b.ts :: api > setup :: passed",
      "c.ts :: api > works :: failed",
      "b.ts :: api > works :: passed",
      "c.ts :: api :: failed",
    ]);

    // b: describe("api") { it("works") }; c: describe("api") { describe("v2") { it("works") } }.
    const nested = "# ./b.ts\n# Subtest: api\n    ok 1 - works\n    1..1\nok 1 - api\n" +
      "# ./c.ts\n# Subtest: api\n    ok 1 - works\n    ok 2 - v2\n    1..2\nok 2 - api\n";
    expect(place(nested, [
      ["_test_suite.ts", "api > v2 > works", "passed"],
      ["ext:cli/40_test.js", "api > works", "passed"],
      ["ext:cli/40_test.js", "api > v2", "passed"],
    ], ["b.ts", "c.ts"])).toEqual([
      "c.ts :: api > v2 > works :: passed",
      "b.ts :: api > works :: passed",
      "c.ts :: api > v2 :: passed",
    ]);

    // a: h1(["y"]), h2(["x"]) (failing); b: h1(["x"]). JUnit lists h1's cases (y, then b's x) before h2's.
    const helpers = "# ./a.ts\nok 1 - y\nnot ok 2 - x\n# ./b.ts\nok 3 - x\n";
    expect(place(helpers, [
      ["_h1.ts", "y", "passed"],
      ["_h1.ts", "x", "passed"],
      ["_h2.ts", "x", "failed"],
    ], ["a.ts", "b.ts"])).toEqual([
      "a.ts :: y :: passed",
      "b.ts :: x :: passed",
      "a.ts :: x :: failed",
    ]);
  });

  test("keeps cases it cannot place, and every case without TAP", () => {
    const cases: JUnitCase[] = [
      { file: "ext:cli/40_test.js", name: "unknown > step", outcome: "passed" },
      { file: "_helper.ts", name: "never in tap", outcome: "passed" },
      { file: "ext:cli/40_test.js", name: "same root > in neither", outcome: "passed" },
    ];
    expect(assignDenoOrigins(cases, origins(), FIXTURE_FILES)).toEqual(cases);
    expect(assignDenoOrigins(cases, [], FIXTURE_FILES)).toBe(cases);
  });
});

describe("buno's step report", () => {
  test("parseStepReport reads records and skips anything else", () => {
    const text = [
      JSON.stringify({ file: "file:///r/a_test.ts", name: "t > s", outcome: "passed" }),
      JSON.stringify({ file: "file:///r/a_test.ts", name: "t > bad", outcome: "failed", message: "Uncaught Error: x" }),
      JSON.stringify({ file: "file:///r/a_test.ts", name: "t > ign", outcome: "skipped" }),
      JSON.stringify({ file: "file:///r/a_test.ts", name: "t > odd", outcome: "running" }),
      "null",
      '{"file":"file:///r/a_test.ts","name":"t > cut',
    ].join("\n");
    expect(parseStepReport(text)).toEqual([
      { file: "file:///r/a_test.ts", name: "t > s", outcome: "passed", message: undefined },
      { file: "file:///r/a_test.ts", name: "t > bad", outcome: "failed", message: "Uncaught Error: x" },
      { file: "file:///r/a_test.ts", name: "t > ign", outcome: "skipped", message: undefined },
    ]);
  });

  test("readBunoCases appends the group's step cases to the JUnit cases", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-steps-"));
    try {
      const xml = join(work, "buno.xml");
      writeFileSync(xml, `<testsuites><testsuite name="a_test.ts" file="a_test.ts"><testcase name="t" file="a_test.ts" /></testsuite></testsuites>`);
      const steps = join(work, "steps.jsonl");
      // By real path, as buno writes them (Bun.main).
      const record = (file: string, name: string) => JSON.stringify({ file: `file://${join(realpathSync(work), file)}`, name, outcome: "passed" });
      // A nested `deno test` child writes records for its own files: dropped.
      writeFileSync(steps, `${record("a_test.ts", "t > s")}\n${record("child/x_test.ts", "x > s")}\n`);
      const files = new Set(["a_test.ts"]);
      expect(readBunoCases(xml, steps, work, files)?.map((c) => `${c.file} :: ${c.name}`)).toEqual(["a_test.ts :: t", "a_test.ts :: t > s"]);
      expect(readBunoCases(xml, join(work, "none.jsonl"), work, files)?.length).toBe(1);
      expect(readBunoCases(join(work, "none.xml"), steps, work, files)).toBeUndefined();
      // The records name the real path (Bun.main): a group directory reached
      // through a symlink (macOS's /var) still matches them.
      const link = `${work}-link`;
      symlinkSync(work, link);
      try {
        expect(readBunoCases(join(link, "buno.xml"), join(link, "steps.jsonl"), link, files)?.map((c) => c.name)).toEqual(["t", "t > s"]);
      } finally {
        rmSync(link, { force: true });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

const hasDeno = Bun.which("deno") !== null;
const repo = resolve(import.meta.dir, "../..");
const originsDir = join(import.meta.dir, "fixtures", "deno-origins");

describe.skipIf(!hasDeno)("Deno cases from the repo-tests harness", () => {
  test("pair with buno's by test file and outcome: BDD steps, t.step, helper-registered tests", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-origins-"));
    try {
      const rel = [...FIXTURE_FILES].map((f) => `./${f}`);
      const env = { ...process.env, NO_COLOR: "1" };
      const denoXml = join(work, "deno.xml");
      const d = Bun.spawnSync(["deno", "test", "-A", "--no-check", "--reporter=tap", `--junit-path=${denoXml}`, ...rel], {
        cwd: originsDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const deno = readDenoCases(denoXml, d.stdout.toString(), originsDir, FIXTURE_FILES) ?? [];
      const perFile = (file: string) => deno.filter((c) => c.file === file).length;
      expect(deno.every((c) => FIXTURE_FILES.has(c.file))).toBe(true);
      expect(perFile("bdd.fixture.ts")).toBe(6);
      expect(perFile("helper_a.fixture.ts")).toBe(3);
      expect(perFile("helper_b.fixture.ts")).toBe(4);
      expect(perFile("same_root_a.fixture.ts")).toBe(3);
      expect(perFile("same_root_b.fixture.ts")).toBe(3);
      expect(perFile("steps.fixture.ts")).toBe(8);

      const bunXml = join(work, "buno.xml");
      const bunSteps = join(work, "buno-steps.jsonl");
      Bun.spawnSync(
        [process.execPath, "test", "--isolate", "--preload", join(repo, "src/polyfill.ts"), "--reporter=junit", `--reporter-outfile=${bunXml}`, ...rel],
        { cwd: originsDir, env: { ...env, BUNO_STEP_REPORT: bunSteps }, stdout: "pipe", stderr: "pipe" },
      );
      const buno = readBunoCases(bunXml, bunSteps, originsDir, FIXTURE_FILES) ?? [];
      // Every case pairs, with the same outcome.
      const differ = mergeCases(deno, buno).filter((t) => t.deno !== t.buno);
      expect(differ).toEqual([]);
      // Step failures carry Deno's message.
      const message = (cases: JUnitCase[], name: string) => cases.find((c) => c.name === name)?.message;
      expect(message(buno, "failing parent > bad")).toBe(message(deno, "failing parent > bad"));
      expect(message(buno, "failing parent > bad")).toBe("Uncaught Error: boom");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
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

describe("extensionSources", () => {
  test("lists extension scripts, not tests, declarations, dot-directories or node_modules", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-ext-"));
    try {
      const files = [
        "extensions/models/a.ts",
        "extensions/models/_lib/b.ts",
        "extensions/reports/c.tsx",
        "extensions/models/a_test.ts",
        "extensions/models/a.test.ts",
        "extensions/models/types.d.ts",
        "extensions/.hidden/x.ts",
        "extensions/node_modules/y/index.js",
        "extensions/models/readme.md",
        "tests/property/schemas_test.ts",
        "scripts/tool.ts",
      ];
      for (const f of files) {
        mkdirSync(join(work, f, ".."), { recursive: true });
        writeFileSync(join(work, f), "");
      }
      expect(extensionSources(work).map((f) => f.slice(work.length + 1))).toEqual([
        "extensions/models/_lib/b.ts",
        "extensions/models/a.ts",
        "extensions/reports/c.tsx",
      ]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("adds the sources of .swamp.yaml's modelsDir, but not one outside the project", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-ext-"));
    try {
      const project = join(work, "p");
      for (const f of ["p/extensions/models/a.ts", "p/models/m.ts", "p/models/m_test.ts", "outside/o.ts"]) {
        mkdirSync(join(work, f, ".."), { recursive: true });
        writeFileSync(join(work, f), "");
      }
      writeFileSync(join(project, ".swamp.yaml"), "modelsDir: models\n");
      expect(extensionSources(project).map((f) => f.slice(project.length + 1))).toEqual([
        "extensions/models/a.ts",
        "models/m.ts",
      ]);
      writeFileSync(join(project, ".swamp.yaml"), "modelsDir: ../outside\n");
      expect(extensionSources(project).map((f) => f.slice(project.length + 1))).toEqual(["extensions/models/a.ts"]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("skips an extensions directory or modelsDir that is a symlink out of the project", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-ext-"));
    try {
      const project = join(work, "p");
      for (const f of ["p/src/keep.ts", "outside/o.ts"]) {
        mkdirSync(join(work, f, ".."), { recursive: true });
        writeFileSync(join(work, f), "");
      }
      symlinkSync(join(work, "outside"), join(project, "extensions"));
      symlinkSync(join(work, "outside"), join(project, "models"));
      writeFileSync(join(project, ".swamp.yaml"), "modelsDir: models\n");
      expect(extensionSources(project)).toEqual([]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("is empty without an extensions directory", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-ext-"));
    try {
      expect(extensionSources(work)).toEqual([]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("prepareSources", () => {
  test("prepares the sources that parse when another does not", async () => {
    const work = mkdtempSync(join(tmpdir(), "buno-ext-"));
    try {
      const good = join(work, "good.ts");
      const bad = join(work, "bad.ts");
      writeFileSync(good, 'import leftPad from "npm:left-pad@1.3.0";\nexport const x = leftPad;\n');
      writeFileSync(bad, "export const = ;\n");
      const cacheDir = join(work, "cache");
      const errors = await prepareSources([bad, good], { cacheDir, install: false });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("bad.ts");
      expect(Object.keys(readAliasManifest(cacheDir))).toEqual(["npm:left-pad@1.3.0"]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
