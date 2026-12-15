// BUNO_STEP_REPORT (src/test.ts): every t.step case, as Deno's JUnit report
// lists it. The fixtures run under `bun test` with the polyfill and, when
// Deno is installed, under `deno test --junit-path`: the step cases must be
// the same, in the same order.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type JUnitCase, parseJUnit, parseStepReport } from "../../scripts/lib/junit.ts";

const repo = resolve(import.meta.dir, "../..");
const fixtureDir = join(import.meta.dir, "fixtures", "step-report");
const FIXTURES = ["./edge.fixture.ts", "./retry.fixture.ts"];
const hasDeno = Bun.which("deno") !== null;

type Case = [file: string, name: string, outcome: JUnitCase["outcome"], message?: string];
const row = (c: JUnitCase): Case => {
  const file = c.file.replace(/^.*\//, "");
  return c.message === undefined ? [file, c.name, c.outcome] : [file, c.name, c.outcome, c.message];
};

/** Deno 2.9.9's step cases for the fixtures (`deno test --junit-path`). */
const DENO_STEPS: Case[] = [
  ["edge.fixture.ts", "throws a string > str", "failed", 'Uncaught "x"'],
  ["edge.fixture.ts", "nested failures > one bad child", "failed", "1 test step failed"],
  ["edge.fixture.ts", "nested failures > one bad child > bad", "failed", "Uncaught TypeError: nope"],
  ["edge.fixture.ts", "nested failures > two bad children", "failed", "2 test steps failed"],
  ["edge.fixture.ts", "nested failures > two bad children > bad 1", "failed", "Uncaught Error: 1"],
  ["edge.fixture.ts", "nested failures > two bad children > bad 2", "failed", "Uncaught Error: 2"],
  ["edge.fixture.ts", "unawaited > outer", "failed", "Completed while steps were still running"],
  ["edge.fixture.ts", "unawaited > outer > late", "failed", "Didn't complete before parent"],
  // Every step still running below the parent, not only its children.
  ["edge.fixture.ts", "nested unawaited > outer", "failed", "Completed while steps were still running"],
  ["edge.fixture.ts", "nested unawaited > outer > mid", "failed", "Didn't complete before parent"],
  ["edge.fixture.ts", "nested unawaited > outer > mid > inner", "failed", "Didn't complete before parent"],
  // No `: ` after an error's name when its message is empty.
  ["edge.fixture.ts", "empty message > bare", "failed", "Uncaught Error"],
  ["edge.fixture.ts", "escaped > tab\\there", "passed"],
  ["edge.fixture.ts", "timed out > slow", "passed"],
  // Every attempt's steps, and every repetition's.
  ["retry.fixture.ts", "flaky > attempt 1", "passed"],
  ["retry.fixture.ts", "flaky > check", "failed", "Uncaught Error: first attempt"],
  ["retry.fixture.ts", "flaky > attempt 2", "passed"],
  ["retry.fixture.ts", "flaky > check", "passed"],
  ["retry.fixture.ts", "repeated > run 1", "passed"],
  ["retry.fixture.ts", "repeated > run 2", "passed"],
];

function runBuno(env: Record<string, string>): { stderr: string } {
  const r = Bun.spawnSync(
    [process.execPath, "test", "--isolate", "--preload", join(repo, "src/polyfill.ts"), ...FIXTURES],
    { cwd: fixtureDir, env: { ...process.env, NO_COLOR: "1", ...env }, stdout: "pipe", stderr: "pipe" },
  );
  return { stderr: r.stderr.toString() };
}

describe("BUNO_STEP_REPORT", () => {
  test("lists every step of every attempt with Deno's names, outcomes and messages", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-step-report-"));
    try {
      const report = join(work, "steps.jsonl");
      const { stderr } = runBuno({ BUNO_STEP_REPORT: report });
      const steps = parseStepReport(readFileSync(report, "utf8"));
      expect(steps.every((c) => c.file.startsWith("file://"))).toBe(true);
      expect(steps.map(row)).toEqual(DENO_STEPS);
      // The retry line gives Deno's overview too.
      expect(stderr).toContain("flaky ... retrying (attempt 1 failed) (1 test step failed)");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  test("is off when empty", () => {
    expect(runBuno({ BUNO_STEP_REPORT: "" }).stderr).not.toContain("BUNO_STEP_REPORT");
  }, 30_000);

  test("warns once per test file, and runs the tests, when the file cannot be written", () => {
    const { stderr } = runBuno({ BUNO_STEP_REPORT: join(fixtureDir, "missing-dir", "steps.jsonl") });
    // `--isolate` loads src/test.ts again for each file.
    expect(stderr.split("cannot write BUNO_STEP_REPORT").length - 1).toBe(FIXTURES.length);
    expect(stderr).toContain("flaky ... retrying");
    expect(existsSync(join(fixtureDir, "missing-dir"))).toBe(false);
  }, 30_000);

  test.skipIf(!hasDeno)("matches the step cases of Deno's JUnit report", () => {
    const work = mkdtempSync(join(tmpdir(), "buno-step-report-"));
    try {
      const xml = join(work, "deno.xml");
      Bun.spawnSync(["deno", "test", "-A", "--no-check", `--junit-path=${xml}`, ...FIXTURES], {
        cwd: fixtureDir,
        env: { ...process.env, NO_COLOR: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const denoSteps = parseJUnit(readFileSync(xml, "utf8"), "classname").filter((c) => c.name.includes(" > "));
      expect(denoSteps.map(row)).toEqual(DENO_STEPS);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);
});
