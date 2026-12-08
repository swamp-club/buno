/**
 * scripts/generate-readme.ts and its libraries: region markers and
 * replacement, CRLF handling, the --check diff and exit code, scorecard
 * validation, the compat-areas classification checks, and the surface
 * audit's pure evaluation. No Deno and no conformance run needed: the
 * matrix is rendered from synthetic dumps, and the CLI is driven with
 * `--section scorecard` and a synthetic scorecard.json.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditProblems, classificationProblems, MEMBERS, type MemberEntry } from "../../scripts/lib/compat-areas.ts";
import {
  applyRegions,
  beginMarker,
  endMarker,
  findRegion,
  lineDiff,
  memberKind,
  renderMatrix,
  renderScorecard,
  replaceRegion,
  withEolOf,
} from "../../scripts/lib/readme.ts";
import {
  caseCollisions,
  currentRuntime,
  manifestDigest,
  renderScoreTable,
  type ScorecardJson,
  scorecard,
  scorecardHeader,
  scorecardMeta,
  scorecardProblems,
} from "../../scripts/lib/scorecard.ts";
import { type Dump, evaluate, EXPECTED, INTERNAL, PHASE4 } from "../../scripts/lib/surface.ts";

const repo = resolve(import.meta.dir, "..", "..");
const NAME = "demo";
const doc = (body: string[]) => ["# Title", "", beginMarker(NAME), ...body, endMarker(NAME), "", "tail"].join("\n");

describe("regions", () => {
  test("findRegion returns the body between the markers", () => {
    const r = findRegion(doc(["a", "b"]).split("\n"), NAME);
    expect(r).toEqual({ begin: 2, end: 5, body: ["a", "b"] });
  });

  test("missing, duplicate and misordered markers are errors", () => {
    expect(() => findRegion(["x"], NAME)).toThrow(/no "BEGIN GENERATED: demo" marker/);
    expect(() => findRegion([beginMarker(NAME)], NAME)).toThrow(/no "END GENERATED: demo" marker/);
    expect(() => findRegion([beginMarker(NAME), beginMarker(NAME), endMarker(NAME)], NAME)).toThrow(/2 "BEGIN/);
    expect(() => findRegion([beginMarker(NAME), endMarker(NAME), endMarker(NAME)], NAME)).toThrow(/2 "END/);
    expect(() => findRegion([endMarker(NAME), beginMarker(NAME)], NAME)).toThrow(/comes before its BEGIN/);
  });

  test("a region's name must match exactly", () => {
    const lines = [beginMarker("demo-2"), endMarker("demo-2")];
    expect(() => findRegion(lines, NAME)).toThrow(/no "BEGIN/);
  });

  test("replaceRegion swaps the body and keeps everything else", () => {
    expect(replaceRegion(doc(["old"]), NAME, "new 1\nnew 2\n")).toBe(doc(["new 1", "new 2"]));
    expect(replaceRegion(doc(["old"]), NAME, "")).toBe(doc([]));
  });

  test("replaceRegion rewrites a hand-edited BEGIN line to the canonical marker", () => {
    const text = ["<!-- BEGIN GENERATED: demo -->", "x", endMarker(NAME)].join("\n");
    expect(replaceRegion(text, NAME, "x")).toBe([beginMarker(NAME), "x", endMarker(NAME)].join("\n"));
  });

  test("an up-to-date CRLF README is not stale, and is written back as CRLF", () => {
    const crlf = doc(["a", "b"]).replace(/\n/g, "\r\n");
    const { text, checks } = applyRegions(crlf, { [NAME]: "a\nb" });
    expect(checks).toEqual([{ name: NAME, stale: false, diff: "" }]);
    expect(withEolOf(crlf, text)).toBe(crlf);
    expect(withEolOf(doc([]), text)).toBe(doc(["a", "b"]));
  });

  test("a stale region reports a diff of the changed lines", () => {
    const { text, checks } = applyRegions(doc(["keep", "| n | 1 |", "keep 2"]), { [NAME]: "keep\n| n | 2 |\nkeep 2" });
    expect(checks[0]!.stale).toBe(true);
    expect(checks[0]!.diff).toBe(["@@ region line 1 @@", " keep", "-| n | 1 |", "+| n | 2 |", " keep 2"].join("\n"));
    expect(text).toBe(doc(["keep", "| n | 2 |", "keep 2"]));
  });

  test("lineDiff is empty for equal input and shows insertions and deletions", () => {
    expect(lineDiff(["a", "b"], ["a", "b"])).toBe("");
    expect(lineDiff([], ["x"])).toBe("@@ region line 1 @@\n+x");
    expect(lineDiff(["x"], [])).toBe("@@ region line 1 @@\n-x");
  });
});

// ---------------------------------------------------------------------------

const manifestText = readFileSync(join(repo, "conformance", "deno-unit-manifest.json"), "utf8");
const manifest = JSON.parse(manifestText) as { deno: string };
const want = { denoTag: manifest.deno, manifestSha256: manifestDigest(manifestText) };

function goodScorecard(): ScorecardJson {
  const subsystems = scorecard([
    { subsystem: "fs", tests: [{ outcome: "passed" }, { outcome: "skipped", tag: "permission-model" }] },
    { subsystem: "fs", tests: [{ outcome: "expected-fail", tag: "inspect-format" }] },
    { subsystem: "net", tests: [{ outcome: "passed" }, { outcome: "skipped", tag: "upstream-ignore" }] },
  ]);
  return {
    // Built by the runner's own scorecardMeta(), so these tests see the keys it writes.
    meta: scorecardMeta({
      denoTag: manifest.deno,
      files: ["a_test.ts", "b_test.ts", "c_test.ts"],
      runSkipped: false,
      complete: true,
      failures: 0,
      manifestSha256: want.manifestSha256,
      runtime: { bun: { version: "1.4.5", revision: "abcdef0123456789" }, os: "linux", arch: "x64" },
      date: new Date("2026-12-08T12:00:00Z"),
    }),
    subsystems,
  };
}

describe("scorecard", () => {
  test("manifestDigest ignores CRLF", () => {
    expect(manifestDigest("a\r\nb\r\n")).toBe(manifestDigest("a\nb\n"));
  });

  test("a complete, enforce-mode, failure-free linux-x64 run for this manifest is accepted", () => {
    expect(scorecardProblems(goodScorecard(), want)).toEqual([]);
  });

  test("incomplete, audit-mode, failed, foreign-manifest and non-Linux runs are refused", () => {
    const bad = (edit: (j: ScorecardJson) => void, pattern: RegExp) => {
      const j = goodScorecard();
      edit(j);
      const problems = scorecardProblems(j, want);
      expect(problems.some((p) => pattern.test(p))).toBe(true);
    };
    bad((j) => (j.meta.complete = false), /not complete/);
    bad((j) => (j.meta.Mode = "audit (--run-skipped)"), /not "enforce"/);
    bad((j) => (j.meta.failures = 4), /4 failure/);
    bad((j) => (j.meta.manifestSha256 = "0".repeat(64)), /does not match/);
    bad((j) => (j.meta["Deno tag"] = "v2.9.7"), /Deno tag v2\.9\.7/);
    bad((j) => (j.meta.runtime = { ...j.meta.runtime, os: "darwin", arch: "arm64" }), /darwin-arm64/);
    bad((j) => (j.subsystems[0]!.failed = 1), /subsystem fs has 1 failed/);
    bad((j) => delete (j.meta as Partial<ScorecardJson["meta"]>).complete, /not complete/);
    expect(scorecardProblems({}, want)).toEqual(["not a scorecard.json (no meta or subsystems)"]);
  });

  test("meta has no keys that differ only by case (PowerShell's ConvertFrom-Json refuses them)", () => {
    const meta = scorecardMeta({
      denoTag: manifest.deno,
      files: ["a_test.ts"],
      runSkipped: true,
      complete: false,
      failures: 0,
      manifestSha256: want.manifestSha256,
    });
    expect(caseCollisions(meta)).toEqual([]);
    expect(meta.runtime).toEqual(currentRuntime());
    expect(meta.Platform).toBe(`${process.platform}-${process.arch}`);
    expect(meta.Mode).toBe("audit (--run-skipped)");
    expect(Object.keys(scorecardHeader(meta))).toEqual(["Deno tag", "Bun", "Platform", "Date", "Mode", "Files"]);
    expect(caseCollisions({ a: { Bun: 1, bun: 2 }, b: [{ x: 1, X: 2 }] })).toEqual([
      'meta.a: "Bun" / "bun"',
      'meta.b[0]: "x" / "X"',
    ]);
  });

  test("an old-format scorecard (meta.bun / meta.platform next to Bun / Platform) is refused", () => {
    const j = goodScorecard() as unknown as { meta: Record<string, unknown> };
    const { runtime, ...rest } = j.meta as { runtime: { bun: unknown; os: string; arch: string } };
    j.meta = { ...rest, bun: runtime.bun, platform: { os: runtime.os, arch: runtime.arch } };
    const problems = scorecardProblems(j, want);
    expect(problems).toContain("old-format scorecard (meta.bun / meta.platform, not meta.runtime): rerun bun run test:conformance");
    expect(problems.some((p) => p.includes('"Bun" / "bun"') && p.includes('"Platform" / "platform"'))).toBe(true);
    delete j.meta.bun;
    delete j.meta.platform;
    expect(scorecardProblems(j, want)).toEqual(["no meta.runtime (Bun version, os, arch): rerun bun run test:conformance"]);
  });

  test("the README region quotes the runner's own table, deterministically", () => {
    const j = goodScorecard();
    const body = renderScorecard(j);
    expect(body).toContain(renderScoreTable(j.subsystems).join("\n"));
    expect(body).toContain("**2 of 5 tests pass (40.0%)**");
    expect(body).toContain("1 expected failures and 2 skips");
    expect(body).not.toContain("2026-12-08");
    expect(body).not.toContain("abcdef");
    expect(renderScorecard(goodScorecard())).toBe(body);
  });

  test("renderScoreTable sums an all row", () => {
    const rows = renderScoreTable(goodScorecard().subsystems);
    expect(rows.at(-1)).toBe(
      "| **all** | 3 | 2 | 1 (inspect-format 1) | 2 (permission-model 1, upstream-ignore 1) | 0 | 5 | 40.0% |",
    );
  });
});

// ---------------------------------------------------------------------------

describe("compat areas", () => {
  test("every one of Deno 2.9.8's 136 members is classified once", () => {
    expect(Object.keys(MEMBERS).length).toBe(136);
    const phase4 = Object.entries(MEMBERS).filter(([, e]) => e.status === "phase4").map(([n]) => n);
    expect(phase4.length).toBe(25);
    // Every partial entry says what differs.
    for (const [n, e] of Object.entries(MEMBERS)) if (e.status === "partial") expect([n, e.note ?? ""]).not.toEqual([n, ""]);
  });

  test("an unclassified member and an unknown entry are both problems", () => {
    const members: Record<string, MemberEntry> = { a: { area: "Errors", status: "yes" }, gone: { area: "Errors", status: "yes" } };
    expect(classificationProblems(["a", "added"], members)).toEqual([
      "unclassified Deno member: added (add it to scripts/lib/compat-areas.ts)",
      "unknown member in scripts/lib/compat-areas.ts: gone (Deno does not have it)",
    ]);
    expect(classificationProblems(["a"], { a: { area: "Nope" as never, status: "yes" } })).toEqual([
      'a: unknown area "Nope"',
    ]);
  });

  test("statuses must agree with the audit", () => {
    const members: Record<string, MemberEntry> = {
      implemented: { area: "Errors", status: "phase4" },
      absent: { area: "Errors", status: "yes" },
      wrongReason: { area: "Errors", status: "phase4" },
      fine: { area: "Errors", status: "phase4" },
    };
    const missing = new Map([["absent", PHASE4], ["wrongReason", INTERNAL], ["fine", PHASE4]]);
    expect(auditProblems(Object.keys(members), missing, PHASE4, members)).toEqual([
      "implemented is marked phase4 but buno implements it",
      "absent is marked yes but buno does not have it",
      `wrongReason is marked phase4 but the audit's reason is ${JSON.stringify(INTERNAL)}`,
    ]);
  });

  test("memberKind", () => {
    expect(memberKind("FsFile", "function")).toBe("class");
    expect(memberKind("open", "function")).toBe("function");
    expect(memberKind("env", "object")).toBe("object");
    expect(memberKind("pid", "number")).toBe("number");
  });
});

// ---------------------------------------------------------------------------

const fn = (length = 0) => ({ descriptor: { kind: "data" }, type: "function", length, statics: [] });
function dumps(): { deno: Dump; buno: Dump } {
  return {
    deno: {
      names: ["open", "FsFile", "openKv", "stdin"],
      symbols: [],
      members: {
        open: fn(2),
        FsFile: { ...fn(), prototype: ["read"] },
        openKv: fn(),
        stdin: { descriptor: { kind: "data" }, type: "object", keys: [], instanceOf: ["read", "[REF]"] },
      },
    },
    buno: {
      names: ["open", "FsFile", "stdin"],
      symbols: [],
      members: {
        open: fn(2),
        FsFile: { ...fn(), prototype: ["read"] },
        stdin: { descriptor: { kind: "data" }, type: "object", keys: [], instanceOf: ["read"] },
      },
    },
  };
}

describe("surface audit evaluation", () => {
  test("findings carry their EXPECTED reason; unexpected and stale entries are reported", () => {
    const { deno, buno } = dumps();
    const r = evaluate(deno, buno, { "missing:openKv": PHASE4, "missing:gone": PHASE4, "stale.keys:x": INTERNAL });
    expect(r.findings).toEqual([
      { key: "missing:openKv", detail: "absent from buno", reason: PHASE4 },
      { key: "stdin.instanceOf:[REF]", detail: "absent from buno" },
    ]);
    expect(r.unexpected.map((f) => f.key)).toEqual(["stdin.instanceOf:[REF]"]);
    // missing:gone is not stale: Deno has no `gone` on this platform.
    expect(r.stale).toEqual(["stale.keys:x"]);
    expect(r.present).toBe(3);
    expect([...r.byReason]).toEqual([[PHASE4, ["missing:openKv"]]]);
  });

  test("the shipped EXPECTED table names Phase 4 for missing members", () => {
    expect(EXPECTED["missing:openKv"]).toBe(PHASE4);
    expect(PHASE4).toMatch(/^Phase 4: not implemented yet/);
    expect(Object.values(EXPECTED).some((r) => /out of scope/.test(r))).toBe(false);
  });

  test("renderMatrix counts statuses per area and lists every member with its shape", () => {
    const { deno, buno } = dumps();
    const audit = evaluate(deno, buno, { "missing:openKv": PHASE4, "stdin.instanceOf:[REF]": INTERNAL });
    const members: Record<string, MemberEntry> = {
      open: { area: "Filesystem", status: "yes" },
      FsFile: { area: "Filesystem", status: "partial", note: "a | b" },
      openKv: { area: "KV and cron", status: "phase4" },
      stdin: { area: "Stdio and inspect", status: "yes" },
    };
    const body = renderMatrix({ audit, members, denoVersion: "2.9.8" });
    expect(body).toContain("Deno 2.9.8 exposes 4 members");
    expect(body).toContain("buno implements 3 of them: 2 as Deno does, 1 with a documented difference");
    expect(body).toContain("| Filesystem | 2 | 1 | 1 | 0 | 0 |");
    expect(body).toContain("| **all** | 4 | 2 | 1 | 1 | 0 |");
    expect(body).toContain("| Filesystem | `FsFile` | class | partial | exact | a \\| b |");
    expect(body).toContain("| KV and cron | `openKv` | function | Phase 4 | — |  |");
    expect(body).toContain("| Stdio and inspect | `stdin` | object | yes | differs: `instanceOf:[REF]` (internal keys) |  |");
    // FsFile sorts before open (code-point order), whatever the locale.
    expect(body.indexOf("`FsFile`")).toBeLessThan(body.indexOf("`open`"));
    expect(renderMatrix({ audit, members, denoVersion: "2.9.8" })).toBe(body);
  });
});

// ---------------------------------------------------------------------------

describe("generate-readme CLI (--section scorecard)", () => {
  const cli = (...args: string[]) =>
    Bun.spawnSync([process.execPath, join(repo, "scripts", "generate-readme.ts"), ...args], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });

  test("writes the region, then --check passes, and fails with a diff after a hand edit", () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-readme-"));
    try {
      const readme = join(dir, "README.md");
      const card = join(dir, "scorecard.json");
      writeFileSync(card, JSON.stringify(goodScorecard()));
      const region = "conformance-scorecard";
      // CRLF on disk, as a Windows checkout has it.
      writeFileSync(readme, ["# x", "", beginMarker(region), endMarker(region), ""].join("\r\n"));
      const args = ["--section", "scorecard", "--scorecard", card, "--readme", readme];

      const stale = cli("--check", ...args);
      expect(stale.exitCode).toBe(1);
      expect(stale.stdout.toString()).toContain(`STALE ${readme}: ${region}`);

      const gen = cli(...args);
      expect(gen.exitCode).toBe(0);
      const written = readFileSync(readme, "utf8");
      expect(written).toContain("**2 of 5 tests pass (40.0%)**");
      expect(written.split("\n").every((l) => l === "" || l.endsWith("\r"))).toBe(true);

      const again = cli(...args);
      expect(again.stdout.toString()).toContain("unchanged");
      expect(readFileSync(readme, "utf8")).toBe(written);
      expect(cli("--check", ...args).exitCode).toBe(0);

      writeFileSync(readme, written.replace("| 40.0% |", "| 41.0% |"));
      const edited = cli("--check", ...args);
      expect(edited.exitCode).toBe(1);
      expect(edited.stdout.toString()).toContain("+| **all** | 3 | 2 |");
      expect(edited.stdout.toString()).toContain("41.0%");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses an invalid scorecard and a README without markers", () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-readme-"));
    try {
      const readme = join(dir, "README.md");
      const card = join(dir, "scorecard.json");
      const j = goodScorecard();
      j.meta.complete = false;
      writeFileSync(card, JSON.stringify(j));
      writeFileSync(readme, "# no markers\n");
      const args = ["--section", "scorecard", "--scorecard", card, "--readme", readme];
      const refused = cli(...args);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain("not complete");

      // A scorecard written before meta.runtime, as the old runner wrote it.
      const old = goodScorecard() as unknown as { meta: Record<string, unknown> };
      const { runtime, ...rest } = old.meta as { runtime: { bun: unknown; os: string; arch: string } };
      old.meta = { ...rest, bun: runtime.bun, platform: { os: runtime.os, arch: runtime.arch } };
      writeFileSync(card, JSON.stringify(old));
      const oldFormat = cli(...args);
      expect(oldFormat.exitCode).toBe(1);
      expect(oldFormat.stderr.toString()).toContain("old-format scorecard");

      writeFileSync(card, JSON.stringify(goodScorecard()));
      const noMarkers = cli(...args);
      expect(noMarkers.exitCode).toBe(1);
      expect(noMarkers.stderr.toString()).toContain('no "BEGIN GENERATED: conformance-scorecard" marker');
      expect(readFileSync(readme, "utf8")).toBe("# no markers\n");

      expect(cli("--section", "nope", "--readme", readme).exitCode).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
