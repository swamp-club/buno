// The opt-in Deno.bench runner (scripts/bench.ts, src/bench.ts): the same
// bench files run under `deno bench --json` and the runner, and selection,
// order, groups, baselines, results, failure messages and exit status are
// compared. Also mitata's number formatting.

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { avgToIterPerS, type BenchDescription, fmtDuration, planBenches } from "../../src/bench.ts";

const repo = resolve(import.meta.dir, "../..");
const fixtures = "test/bun-only/fixtures";
const hasDeno = Bun.which("deno") !== null;

interface JsonBench {
  name: string;
  group: string | null;
  baseline: boolean;
  results: ({ ok: { n: number; highPrecision: boolean; usedExplicitTimers: boolean } } | {
    failed: { name: string; message: string; exceptionMessage?: string };
  })[];
}

function run(cmd: string[]): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync(cmd, { cwd: repo, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

function summarize(stdout: string) {
  const out = JSON.parse(stdout) as { version: number; benches: JsonBench[] };
  return {
    version: out.version,
    benches: out.benches.map((b) => {
      const r = b.results[0]!;
      return [
        b.name,
        b.group,
        b.baseline,
        "ok" in r
          ? { highPrecision: r.ok.highPrecision, usedExplicitTimers: r.ok.usedExplicitTimers }
          : `${r.failed.name}: ${r.failed.message}`,
      ];
    }),
  };
}

const deno = (file: string) => run(["deno", "bench", "-A", "--no-check", "--json", `${fixtures}/${file}`]);
const buno = (file: string) => run([process.execPath, "scripts/bench.ts", "--json", `${fixtures}/${file}`]);

describe.skipIf(!hasDeno)("bench runner matches deno bench", () => {
  test("selection, order, groups, results and failures", () => {
    const d = deno("sample.bench_fixture.ts");
    const b = buno("sample.bench_fixture.ts");
    expect(summarize(b.stdout)).toEqual(summarize(d.stdout));
    expect(summarize(d.stdout).benches.length).toBe(18);
    expect(d.code).toBe(1);
    expect(b.code).toBe(1);
    expect(d.stderr).toContain("error: Bench failed");
    expect(b.stderr).toContain("error: Bench failed");
  }, 120_000);

  test("only: runs the only benches and fails the run", () => {
    const d = deno("only.bench_fixture.ts");
    const b = buno("only.bench_fixture.ts");
    expect(summarize(b.stdout)).toEqual(summarize(d.stdout));
    expect(summarize(d.stdout).benches.map((x) => x[0])).toEqual(["the only", "also only"]);
    for (const r of [d, b]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('error: Bench failed because the "only" option was used');
    }
  }, 120_000);

  test("validation errors at load fail the file", () => {
    // The JSON reporters omit uncaught errors; the console reporters print them.
    const d = run(["deno", "bench", "-A", "--no-check", `${fixtures}/invalid.bench_fixture.ts`]);
    const b = run([process.execPath, "scripts/bench.ts", `${fixtures}/invalid.bench_fixture.ts`]);
    for (const r of [d, b]) {
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).toContain("The bench name can't be empty");
    }
  }, 120_000);
});

describe("bench runner console report", () => {
  test("prints Deno's table, group headers, summary and errors", () => {
    const r = run([process.execPath, "scripts/bench.ts", `${fixtures}/sample.bench_fixture.ts`]);
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^\| benchmark +\| time\/iter \(avg\) \| +iter\/s \| +\(min … max\) +\| +p75 \| +p99 \| +p995 \|$/m);
    expect(r.stdout).toMatch(/^\| plain +\| +[\d.]+ [pnµm]?s \|/m);
    expect(r.stdout).toContain("group g1\n");
    expect(r.stdout).toMatch(/summary\n {2}grouped baseline\n +[\d.]+x (?:faster|slower) than grouped other/);
    expect(r.stdout).toMatch(/^start twice +error: TypeError: BenchContext::start\(\) has already been invoked/m);
    expect(r.stdout).toContain("prints: bench output\n");
    expect(r.stderr).toContain("error: Bench failed");
  }, 120_000);
});

describe("planBenches", () => {
  const d = (name: string, extra: Partial<BenchDescription> = {}) =>
    ({ id: 0, name, fn() {}, origin: "", async: false, ignore: false, only: false, baseline: false, ...extra }) as
      BenchDescription;
  test("ungrouped first, groups in first-seen order, stable within", () => {
    const plan = planBenches([d("a", { group: "x" }), d("b"), d("c", { group: "y" }), d("e", { group: "x" }), d("f")]);
    expect(plan.benches.map((b) => b.name)).toEqual(["b", "f", "a", "e", "c"]);
    expect(plan.usedOnly).toBe(false);
  });
  test("only, ignore and filter", () => {
    expect(planBenches([d("a"), d("b", { only: true }), d("c", { only: true, ignore: true })]).benches.map((b) => b.name))
      .toEqual(["b"]);
    expect(planBenches([d("abc"), d("xbz"), d("q")], "b").benches.map((b) => b.name)).toEqual(["abc", "xbz"]);
    expect(planBenches([d("abc"), d("xbz"), d("q")], "/^x/").benches.map((b) => b.name)).toEqual(["xbz"]);
  });
});

describe("mitata formatting", () => {
  test("avgToIterPerS (mitata's own test vectors)", () => {
    expect(avgToIterPerS(55.85)).toBe("17,910,000");
    expect(avgToIterPerS(64_870_000.0)).toBe("15.4");
    expect(avgToIterPerS(104_370_000.0)).toBe("9.6");
    expect(avgToIterPerS(640_000.0)).toBe("1,563");
    expect(avgToIterPerS(6_400_000.0)).toBe("156.3");
    expect(avgToIterPerS(46_890_000.0)).toBe("21.3");
    expect(avgToIterPerS(100_000_000.0)).toBe("10.0");
    expect(avgToIterPerS(1_000_000_000.0)).toBe("1.0");
    expect(avgToIterPerS(5_920_000_000.0)).toBe("0.2");
  });
  test("fmtDuration", () => {
    expect(fmtDuration(0.5337)).toBe("533.7 ps");
    expect(fmtDuration(2.6)).toBe("2.6 ns");
    expect(fmtDuration(57_600)).toBe("57.6 µs");
    expect(fmtDuration(1_002_871)).toBe("1.0 ms");
    expect(fmtDuration(2.5e9)).toBe("2.5 s");
  });
});
