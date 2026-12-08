/**
 * Upstream conformance scorecard: the per-subsystem tally, its Markdown
 * table, and the checks a scorecard must pass before the README quotes it.
 *
 * scripts/run-deno-conformance.ts builds the scorecard and writes
 * `.cache/conformance/scorecard.{json,md}`; scripts/generate-readme.ts reads
 * the JSON back and renders the same table with `renderScoreTable`, so the
 * README and the CI artifact cannot disagree.
 *
 * The counts depend on the platform: the manifest has `platforms`-limited
 * entries (watchFsRename on darwin, the vsock cases on linux, …) and
 * upstream's `ignore: Deno.build.os …` changes the `upstream-ignore` counts.
 * The README quotes the Linux x64 run only (README_PLATFORM).
 */

import { createHash } from "node:crypto";

export type Outcome = "passed" | "expected-fail" | "skipped" | "failed";

/** The part of a per-file result the scorecard reads. */
export interface ScoredFile {
  subsystem: string;
  tests: { outcome: Outcome; tag?: string }[];
}

export interface SubsystemScore {
  subsystem: string;
  files: number;
  passed: number;
  expectedFail: Record<string, number>;
  skipped: Record<string, number>;
  failed: number;
  total: number;
}

export function scorecard(results: ScoredFile[]): SubsystemScore[] {
  const by = new Map<string, SubsystemScore>();
  for (const f of results) {
    let s = by.get(f.subsystem);
    if (!s) {
      s = { subsystem: f.subsystem, files: 0, passed: 0, expectedFail: {}, skipped: {}, failed: 0, total: 0 };
      by.set(f.subsystem, s);
    }
    s.files++;
    for (const t of f.tests) {
      s.total++;
      if (t.outcome === "passed") s.passed++;
      else if (t.outcome === "failed") s.failed++;
      else if (t.outcome === "expected-fail") s.expectedFail[t.tag!] = (s.expectedFail[t.tag!] ?? 0) + 1;
      else s.skipped[t.tag ?? "untagged"] = (s.skipped[t.tag ?? "untagged"] ?? 0) + 1;
    }
  }
  return [...by.values()].sort((a, b) => a.subsystem.localeCompare(b.subsystem));
}

export function fmtTags(r: Record<string, number>): string {
  const e = Object.entries(r);
  if (!e.length) return "0";
  const n = e.reduce((a, [, v]) => a + v, 0);
  return `${n} (${e.map(([k, v]) => `${k} ${v}`).join(", ")})`;
}

export interface ScoreTotals {
  files: number;
  passed: number;
  failed: number;
  total: number;
  expectedFail: Record<string, number>;
  skipped: Record<string, number>;
}

export function totals(scores: SubsystemScore[]): ScoreTotals {
  const sum: ScoreTotals = { files: 0, passed: 0, failed: 0, total: 0, expectedFail: {}, skipped: {} };
  for (const s of scores) {
    sum.files += s.files;
    sum.passed += s.passed;
    sum.failed += s.failed;
    sum.total += s.total;
    for (const [k, v] of Object.entries(s.expectedFail)) sum.expectedFail[k] = (sum.expectedFail[k] ?? 0) + v;
    for (const [k, v] of Object.entries(s.skipped)) sum.skipped[k] = (sum.skipped[k] ?? 0) + v;
  }
  return sum;
}

/** Passed over total, one decimal place (skips and expected failures count against it). */
export const percent = (passed: number, total: number) => total ? ((100 * passed) / total).toFixed(1) : "0.0";

/** The subsystem table, one line per row, with an `all` row last. Pure. */
export function renderScoreTable(scores: SubsystemScore[]): string[] {
  const lines = [
    "| Subsystem | Files | Passed | Expected-fail by tag | Skipped by tag | Failed | Total | Score |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const s of scores) {
    lines.push(
      `| ${s.subsystem} | ${s.files} | ${s.passed} | ${fmtTags(s.expectedFail)} | ${fmtTags(s.skipped)} | ${s.failed} | ${s.total} | ${
        percent(s.passed, s.total)
      }% |`,
    );
  }
  const sum = totals(scores);
  lines.push(
    `| **all** | ${sum.files} | ${sum.passed} | ${fmtTags(sum.expectedFail)} | ${fmtTags(sum.skipped)} | ${sum.failed} | ${sum.total} | ${
      percent(sum.passed, sum.total)
    }% |`,
  );
  return lines;
}

/**
 * SHA-256 of the manifest text with CRLF folded to LF, so a Windows
 * checkout (`core.autocrlf`) hashes the same as Linux.
 */
export function manifestDigest(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

/** The platform whose scorecard the README quotes. */
export const README_PLATFORM = "linux-x64";

/** The human-readable header: the .md's bullet list, and the capitalized keys of `meta`. */
export interface ScorecardHeader {
  "Deno tag": string;
  "Bun": string;
  "Platform": string;
  "Date": string;
  "Mode": string;
  "Files": string;
}

/** What the scorecard was measured on. */
export interface ScorecardRuntime {
  bun: { version: string; revision: string };
  os: string;
  arch: string;
}

/**
 * `meta` in scorecard.json: the header plus the machine-checked fields.
 *
 * No two keys may differ only by case. An earlier format carried `bun` and
 * `platform` objects next to the `Bun` and `Platform` header strings, and
 * PowerShell's ConvertFrom-Json refuses such JSON ("... contains the
 * duplicated keys 'Bun' and 'bun'": its objects are case-insensitive), so
 * a Windows user could not read the CI artifact. The structured fields live
 * under `runtime` now, and scorecardProblems() refuses case collisions.
 */
export interface ScorecardMeta extends ScorecardHeader {
  /** Every allowlisted file ran (no --file/--phase filter) in enforce mode. */
  complete: boolean;
  /** Conformance problems (unexpected failures, stale entries, crashes). */
  failures: number;
  manifestSha256: string;
  runtime: ScorecardRuntime;
}

/** The running Bun and platform. */
export function currentRuntime(): ScorecardRuntime {
  return { bun: { version: Bun.version, revision: Bun.revision }, os: process.platform, arch: process.arch };
}

export interface ScorecardMetaInput {
  denoTag: string;
  files: string[];
  /** Audit mode (`--run-skipped`) rather than enforce mode. */
  runSkipped: boolean;
  complete: boolean;
  failures: number;
  manifestSha256: string;
  runtime?: ScorecardRuntime;
  date?: Date;
}

/** The `meta` scripts/run-deno-conformance.ts writes. Pure given `runtime` and `date`. */
export function scorecardMeta(o: ScorecardMetaInput): ScorecardMeta {
  const runtime = o.runtime ?? currentRuntime();
  return {
    "Deno tag": o.denoTag,
    "Bun": `${runtime.bun.version} (${runtime.bun.revision.slice(0, 9)})`,
    "Platform": `${runtime.os}-${runtime.arch}`,
    "Date": (o.date ?? new Date()).toISOString().slice(0, 10),
    "Mode": o.runSkipped ? "audit (--run-skipped)" : "enforce",
    "Files": o.files.join(", "),
    complete: o.complete,
    failures: o.failures,
    manifestSha256: o.manifestSha256,
    runtime,
  };
}

/** The header part of `meta`, in order, for the .md. */
export function scorecardHeader(meta: ScorecardMeta): ScorecardHeader {
  const { "Deno tag": denoTag, Bun, Platform, Date, Mode, Files } = meta;
  return { "Deno tag": denoTag, Bun, Platform, Date, Mode, Files };
}

/**
 * Object keys, at any depth, that differ only by case from a sibling
 * (`meta: "Bun" / "bun"`): JSON that PowerShell's ConvertFrom-Json refuses.
 */
export function caseCollisions(value: unknown, path = "meta"): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => caseCollisions(v, `${path}[${i}]`));
  const out: string[] = [];
  const seen = new Map<string, string>();
  for (const [k, v] of Object.entries(value)) {
    const prior = seen.get(k.toLowerCase());
    if (prior !== undefined) out.push(`${path}: ${JSON.stringify(prior)} / ${JSON.stringify(k)}`);
    else seen.set(k.toLowerCase(), k);
    out.push(...caseCollisions(v, `${path}.${k}`));
  }
  return out;
}

export interface ScorecardJson {
  meta: ScorecardMeta;
  subsystems: SubsystemScore[];
  files?: unknown[];
}

export interface ScorecardExpectations {
  denoTag: string;
  manifestSha256: string;
  platform?: string;
}

/**
 * Why a scorecard may not be quoted in the README (empty when it may):
 * it must come from a complete enforce-mode run with no failures, against
 * the current manifest and Deno tag, on README_PLATFORM.
 */
export function scorecardProblems(json: unknown, want: ScorecardExpectations): string[] {
  const problems: string[] = [];
  const j = json as Partial<ScorecardJson> | null;
  const meta = j?.meta as Partial<ScorecardMeta> | undefined;
  if (!meta || !Array.isArray(j?.subsystems)) return ["not a scorecard.json (no meta or subsystems)"];
  const platform = want.platform ?? README_PLATFORM;
  if (meta.complete !== true) problems.push("the run was not complete (a --file/--phase/--run-skipped run, or an older runner)");
  if (meta.Mode !== "enforce") problems.push(`mode is ${JSON.stringify(meta.Mode)}, not "enforce"`);
  if (meta.failures !== 0) problems.push(`the run had ${meta.failures ?? "an unknown number of"} failure(s)`);
  if (meta.manifestSha256 !== want.manifestSha256) {
    problems.push(
      `manifest hash ${meta.manifestSha256 ?? "(none)"} does not match conformance/deno-unit-manifest.json (${want.manifestSha256})`,
    );
  }
  if (meta["Deno tag"] !== want.denoTag) problems.push(`Deno tag ${meta["Deno tag"]} is not the manifest's ${want.denoTag}`);
  const rt = meta.runtime as Partial<ScorecardRuntime> | undefined;
  if (!rt) {
    problems.push(
      "bun" in meta || "platform" in meta
        ? "old-format scorecard (meta.bun / meta.platform, not meta.runtime): rerun bun run test:conformance"
        : "no meta.runtime (Bun version, os, arch): rerun bun run test:conformance",
    );
  } else {
    const got = `${rt.os}-${rt.arch}`;
    if (got !== platform) problems.push(`platform is ${got}, the README quotes ${platform}`);
    if (!rt.bun?.version) problems.push("no Bun version in meta.runtime.bun");
  }
  const collisions = caseCollisions(meta);
  if (collisions.length) {
    problems.push(
      `meta has keys that differ only by case (${collisions.join(", ")}), which PowerShell's ConvertFrom-Json refuses`,
    );
  }
  for (const s of j!.subsystems as SubsystemScore[]) {
    if (s.failed !== 0) problems.push(`subsystem ${s.subsystem} has ${s.failed} failed test(s)`);
  }
  return problems;
}
