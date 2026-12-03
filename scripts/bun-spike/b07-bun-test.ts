/**
 * B7 — bun test semantics the Deno.test bridge and the harnesses rely on.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, done, info, repoRoot, row, runBun, tmpDir } from "./lib.ts";

row("b07", "bun test (per-test timeout, --isolate preload, lazy bun:test, test.failing, abs preload, junit)");

type Outcome = "pass" | "fail" | "skip";
interface TestRun {
  exitCode: number | null;
  cases: Record<string, Outcome>;
  output: string;
  ms: number;
}

/** Write files into a fresh directory and run `bun test` there with a JUnit report. */
async function bunTest(files: Record<string, string>, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<TestRun & { dir: string }> {
  const dir = tmpDir("b07-");
  for (const [name, src] of Object.entries(files)) await Bun.write(join(dir, name), src);
  const junit = join(dir, "junit.xml");
  const r = await runBun(["test", "--reporter=junit", `--reporter-outfile=${junit}`, ...args], { cwd: opts.cwd ?? dir, timeoutMs: opts.timeoutMs ?? 60_000 });
  const cases: Record<string, Outcome> = {};
  if (existsSync(junit)) {
    const xml = readFileSync(junit, "utf8");
    for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const name = /name="([^"]*)"/.exec(m[1]!)?.[1] ?? "?";
      const body = m[3] ?? "";
      cases[name] = /<failure|<error/.test(body) ? "fail" : /<skipped/.test(body) ? "skip" : "pass";
    }
  }
  return { dir, exitCode: r.exitCode, cases, output: (r.stdout + r.stderr).slice(-1500), ms: r.ms };
}

const sleepTest = (opt: string) => `
import { test } from "bun:test";
test("sleeps 6s", async () => { await Bun.sleep(6000); }${opt});
`;

check(
  "per-test timeout: which value disables the 5 s default",
  async () => {
    const variants: Record<string, string> = {
      none: "",
      "timeout:0": ", { timeout: 0 }",
      "timeout:Infinity": ", { timeout: Infinity }",
      "timeout:2**31-1": ", { timeout: 2 ** 31 - 1 }",
      "numeric 0": ", 0",
      "numeric 2**31-1": ", 2 ** 31 - 1",
    };
    const runs = await Promise.all(
      Object.entries(variants).map(async ([k, opt]) => {
        const r = await bunTest({ "t.test.ts": sleepTest(opt) }, ["./t.test.ts"], { timeoutMs: 30_000 });
        return [k, { outcome: r.cases["sleeps 6s"] ?? `exit ${r.exitCode}`, ms: r.ms }] as const;
      }),
    );
    const res = Object.fromEntries(runs);
    const disabling = Object.entries(res)
      .filter(([k, v]) => k !== "none" && v.outcome === "pass")
      .map(([k]) => k);
    assert(res.none?.outcome === "fail", "control: default 5 s timeout fails a 6 s test", res);
    assert(disabling.length > 0, "some per-test value disables the timeout", res);
    return { results: res, disablesTimeout: disabling };
  },
  { timeoutMs: 45_000 },
);

check("--isolate re-runs the preload per file and isolates globals", async () => {
  const files = {
    "preload.ts": `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify("COUNTER")}, "x"); (globalThis as any).preloaded = ((globalThis as any).preloaded ?? 0) + 1;`,
    "a.test.ts": `import { test, expect } from "bun:test"; test("a", () => { (globalThis as any).leak = "from-a"; expect((globalThis as any).preloaded).toBe(1); });`,
    "b.test.ts": `import { test, expect } from "bun:test"; test("b", () => { expect((globalThis as any).leak).toBeUndefined(); expect((globalThis as any).preloaded).toBe(1); });`,
  };
  const withCounter = (dir: string) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.replace('"COUNTER"', JSON.stringify(join(dir, "counter.txt")))]));
  const isoDir = tmpDir("b07-iso-");
  for (const [k, v] of Object.entries(withCounter(isoDir))) await Bun.write(join(isoDir, k), v);
  const iso = await runBun(["test", "--isolate", "--preload", "./preload.ts", "./a.test.ts", "./b.test.ts"], { cwd: isoDir });
  const isoCount = readFileSync(join(isoDir, "counter.txt"), "utf8").length;
  const shDir = tmpDir("b07-shared-");
  for (const [k, v] of Object.entries(withCounter(shDir))) await Bun.write(join(shDir, k), v);
  const shared = await runBun(["test", "--preload", "./preload.ts", "./a.test.ts", "./b.test.ts"], { cwd: shDir });
  const sharedCount = readFileSync(join(shDir, "counter.txt"), "utf8").length;
  assert(isoCount === 2 && iso.exitCode === 0, "preload ran once per file and globals were isolated", { isoCount, exit: iso.exitCode, out: iso.stderr.slice(-600) });
  return { isolate: { preloadRuns: isoCount, exit: iso.exitCode }, default: { preloadRuns: sharedCount, exit: shared.exitCode, leaked: shared.exitCode !== 0 } };
});

check("lazy bun:test from a preloaded module (throws during preload; works from test files)", async () => {
  const r = await bunTest(
    {
      "preload.ts": `
        let preloadAttempt = "not attempted";
        try { require("bun:test").test("registered-during-preload", () => {}); preloadAttempt = "no throw"; }
        catch (e) { preloadAttempt = "threw: " + (e as Error).message; }
        (globalThis as any).preloadAttempt = preloadAttempt;
        (globalThis as any).lazyTest = (name: string, fn: () => unknown) => {
          try { require("bun:test").test(name, fn); return "registered"; }
          catch (e) { return "threw: " + (e as Error).message; }
        };`,
      "lazy.test.ts": `
        import { test, expect } from "bun:test";
        const g = globalThis as any;
        const topLevel = g.lazyTest("lazy-top-level", () => {});
        test("report", () => {
          const nested = g.lazyTest("lazy-nested", () => {});
          console.log("LAZY " + JSON.stringify({ preload: g.preloadAttempt, topLevel, nested }));
          expect(topLevel).toBe("registered");
        });`,
    },
    ["--preload", "./preload.ts", "./lazy.test.ts"],
  );
  const lazy = /LAZY (\{.*\})/.exec(r.output)?.[1];
  const parsed = lazy ? JSON.parse(lazy) : null;
  // test() outside the runner (plain `bun file.ts`)
  const outside = await runBun(["-e", `try { require("bun:test").test("x", () => {}); console.log("no throw"); } catch (e) { console.log("threw: " + e.message); }`]);
  assert(r.cases["lazy-top-level"] === "pass", "lazily registered test ran", { cases: r.cases, out: r.output });
  return { ...parsed, cases: r.cases, outsideRunner: outside.stdout.trim() || outside.stderr.trim().slice(-300) };
});

check("test.failing: timeout, assertion failure, and unexpected pass", async () => {
  const r = await bunTest(
    {
      "f.test.ts": `
        import { test, expect } from "bun:test";
        test.failing("failing-times-out", async () => { await Bun.sleep(3000); }, 300);
        test.failing("failing-throws", () => { expect(1).toBe(2); });
        test.failing("failing-passes", () => {});`,
    },
    ["./f.test.ts"],
  );
  assert(r.cases["failing-throws"] === "pass" && r.cases["failing-passes"] === "fail", "test.failing inverts results", r.cases);
  return info({ timeoutUnderFailing: r.cases["failing-times-out"], cases: r.cases, note:
      r.cases["failing-times-out"] === "fail"
        ? "a timeout is NOT inverted: an expected-fail test that hangs still reports as a failure (safe for the manifest)"
        : "a timeout IS inverted: an expected-fail test that hangs would count as passing; harness must time out separately" });
});

check("absolute --preload path with cwd outside the project", async () => {
  const polyfill = join(repoRoot, "src", "polyfill.ts");
  const r = await bunTest(
    { "x.test.ts": `import { test, expect } from "bun:test"; test("deno-global", () => { expect(typeof (globalThis as any).Deno?.cwd).toBe("function"); });` },
    ["--preload", polyfill, "./x.test.ts"],
  );
  assert(r.cases["deno-global"] === "pass", "polyfill preloaded from an absolute path", { cases: r.cases, out: r.output });
  return { preload: polyfill, cwd: r.dir, cases: r.cases };
});

check("*_test.ts discovery and JUnit reporter output", async () => {
  const r = await bunTest(
    {
      "foo_test.ts": `import { test } from "bun:test"; test("underscore-file", () => {});`,
      "bar.test.ts": `import { test } from "bun:test"; test("dot-file", () => {});`,
    },
    [],
  );
  const junit = existsSync(join(r.dir, "junit.xml"));
  assert(junit && Object.keys(r.cases).length > 0, "junit file written", { junit, out: r.output });
  return { discovered: r.cases, underscoreTestDiscovered: "underscore-file" in r.cases };
});

await done();
