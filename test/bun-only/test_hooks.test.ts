// Deno.test hooks/retry/repeats/timeout failure semantics that a
// differential test cannot express (the tests fail on purpose): each
// fixture runs under `deno test` and under `bun test` with the polyfill,
// and outcomes, failure messages and side effects are compared.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type JUnitCase, parseJUnit } from "../../scripts/lib/junit.ts";

const repo = resolve(import.meta.dir, "../..");
const fixtures = "test/bun-only/fixtures";
const hasDeno = Bun.which("deno") !== null;

interface Run {
  code: number;
  stdout: string;
  cases: JUnitCase[];
}

function runBoth(fixture: string): { deno: Run; bun: Run } {
  const dir = mkdtempSync(join(tmpdir(), "buno-hooks-"));
  try {
    const file = `${fixtures}/${fixture}`;
    const denoXml = join(dir, "deno.xml");
    const bunXml = join(dir, "bun.xml");
    // CI=false: Bun refuses `.only` when CI is set (".only is disabled in CI
    // environments"); Deno has no such guard, and both still fail the run.
    const env = { ...process.env, NO_COLOR: "1", CI: "false" };
    const d = Bun.spawnSync(["deno", "test", "-A", "--no-check", `--junit-path=${denoXml}`, file], {
      cwd: repo,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const b = Bun.spawnSync(
      [process.execPath, "test", "--preload", "./src/polyfill.ts", "--reporter=junit", `--reporter-outfile=${bunXml}`, `./${file}`],
      { cwd: repo, env, stdout: "pipe", stderr: "pipe" },
    );
    const read = (p: string, attr: "classname" | "file") => {
      try {
        return parseJUnit(readFileSync(p, "utf8"), attr);
      } catch {
        return [];
      }
    };
    return {
      deno: { code: d.exitCode ?? 1, stdout: d.stdout.toString() + d.stderr.toString(), cases: read(denoXml, "classname") },
      bun: { code: b.exitCode ?? 1, stdout: b.stdout.toString() + b.stderr.toString(), cases: read(bunXml, "file") },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Deno: "Uncaught Error: x", "Timed out after 50ms"; buno: "x", "Test timed out after 50ms.". */
function normalize(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  const timeout = /timed out after (\d+)ms/i.exec(message);
  if (timeout) return `timeout ${timeout[1]}`;
  return message.replace(/^Uncaught (?:\w*Error: )?/, "");
}

/** Whether the run printed this exact line (not just echoed it in a source excerpt). */
const printed = (r: Run, line: string) => r.stdout.split(/\r?\n/).some((l) => l.trim() === line);

const shape = (cases: JUnitCase[]) => cases.map((c) => [c.name, c.outcome, normalize(c.message)]);

describe.skipIf(!hasDeno)("Deno.test failure semantics match deno test", () => {
  test("beforeEach/afterEach errors, timeout, retry, repeats", () => {
    const { deno, bun } = runBoth("hook_failures.fixture.ts");
    expect(deno.cases.length).toBe(9);
    expect(shape(bun.cases)).toEqual(shape(deno.cases));
    expect(deno.code).not.toBe(0);
    expect(bun.code).not.toBe(0);
    // The fixture's last test checks hook and body invocation counts.
    expect(bun.cases.find((c) => c.name === "counts")?.outcome).toBe("passed");
  }, 60_000);

  test("a beforeAll error runs no test; afterAll still runs", () => {
    const { deno, bun } = runBoth("before_all_failure.fixture.ts");
    for (const r of [deno, bun]) {
      expect(r.code).not.toBe(0);
      expect(printed(r, "BEFOREALL1")).toBe(true);
      expect(printed(r, "BEFOREALL2")).toBe(false);
      expect(printed(r, "BODY")).toBe(false);
      expect(printed(r, "AFTERALL2")).toBe(true);
      expect(printed(r, "AFTERALL1")).toBe(true);
      expect(r.cases.filter((c) => c.outcome === "passed")).toEqual([]);
    }
    // Deno lists the tests as skipped; bun omits them and reports the hook error.
    expect(deno.cases.map((c) => c.outcome)).toEqual(["skipped", "skipped"]);
  }, 60_000);

  test("an afterAll error fails the run after the tests pass", () => {
    const { deno, bun } = runBoth("after_all_failure.fixture.ts");
    for (const r of [deno, bun]) {
      expect(r.code).not.toBe(0);
      expect(printed(r, "AFTERALL2")).toBe(true);
      expect(printed(r, "AFTERALL1")).toBe(false);
      expect(r.cases.filter((c) => c.name.startsWith("passes")).map((c) => c.outcome)).toEqual(["passed", "passed"]);
    }
  }, 60_000);

  test("only runs only the only tests and fails the run", () => {
    const { deno, bun } = runBoth("only.fixture.ts");
    for (const r of [deno, bun]) {
      expect(r.code).not.toBe(0);
      expect(printed(r, "NOT-ONLY BODY")).toBe(false);
      const passed = r.cases.filter((c) => c.outcome === "passed").map((c) => c.name).sort();
      expect(passed).toEqual(["only each 1", "only each 2", "the only test"]);
    }
  }, 60_000);
});

describe("under bun test", () => {
  const bunTest = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, "test", "--preload", "./src/polyfill.ts", ...args], {
      cwd: repo,
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = p.stdout.toString() + p.stderr.toString();
    return { code: p.exitCode, output, lines: output.split(/\r?\n/).map((l) => l.trim()) };
  };
  const runner = `./${fixtures}/runner.fixture.ts`;

  test("Deno.test and its statics are silent no-ops while a preload runs", () => {
    const r = bunTest("--preload", `./${fixtures}/registers.preload.ts`, runner);
    expect(r.output).not.toContain("during preload");
    expect(r.lines).toContain("PRELOAD-DONE");
    expect(r.lines).not.toContain("PRELOAD-HOOK");
    expect(r.lines.filter((l) => l === "BEFOREALL").length).toBe(1);
    expect(r.lines).toContain("2 pass");
    expect(r.code).toBe(0);
  }, 60_000);

  test("a file loaded again by --rerun-each registers and runs again", () => {
    const r = bunTest("--rerun-each", "2", runner);
    expect(r.output).not.toContain("Nested Deno.test() calls are not supported");
    expect(r.lines.filter((l) => l === "BEFOREALL").length).toBe(2);
    expect(r.lines).toContain("4 pass");
    expect(r.code).toBe(0);
  }, 60_000);
});

describe("outside the test runner", () => {
  test("Deno.test and its statics are silent no-ops, like Deno's noopTest", () => {
    const script = `
      const T = Deno.test;
      const out = [];
      const tryIt = (f) => { try { f(); out.push("ok"); } catch (e) { out.push(e.message); } };
      tryIt(() => T(""));
      tryIt(() => T.beforeAll(123));
      tryIt(() => T.afterEach());
      tryIt(() => T.sanitizer(null));
      tryIt(() => T.each("x"));
      tryIt(() => T.each([1])(5));
      tryIt(() => T.only.each(null)("n"));
      tryIt(() => Deno.bench(""));
      out.push(typeof T.each([]), T.each([]).length, T.length, Deno.bench.length);
      console.log(JSON.stringify(out));
    `;
    const p = Bun.spawnSync([process.execPath, "--preload", "./src/polyfill.ts", "-e", script], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.stderr.toString()).toBe("");
    expect(JSON.parse(p.stdout.toString())).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "function",
      0,
      0,
      0,
    ]);
  });
});
