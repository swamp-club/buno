/**
 * Generated README regions (scripts/generate-readme.ts): region markers,
 * replacement, the `--check` diff, and the two renderers. Everything here
 * is pure so test/bun-only/readme_gen.test.ts can drive it without Deno or
 * a conformance run.
 *
 * A region is the lines between
 *   <!-- BEGIN GENERATED: <name> (bun run docs:readme; do not edit) -->
 *   <!-- END GENERATED: <name> -->
 * Exactly one of each, BEGIN first; anything else is an error. Output is
 * deterministic: no dates, no revisions, no absolute paths, members and
 * subsystems in a fixed order, percentages to one decimal place. Text is
 * compared with CRLF folded to LF (a Windows `actions/checkout` converts the
 * README to CRLF), and a CRLF README is written back as CRLF.
 */

import { AREAS, type MemberEntry, type Status } from "./compat-areas.ts";
import { percent, renderScoreTable, type ScorecardJson, totals } from "./scorecard.ts";
import type { AuditResult } from "./surface.ts";

export const REGIONS = ["compat-matrix", "conformance-scorecard"] as const;
export type RegionName = (typeof REGIONS)[number];

export const beginMarker = (name: string) => `<!-- BEGIN GENERATED: ${name} (bun run docs:readme; do not edit) -->`;
export const endMarker = (name: string) => `<!-- END GENERATED: ${name} -->`;

export const normalizeEol = (text: string) => text.replace(/\r\n/g, "\n");

export interface Region {
  /** Line index of the BEGIN marker. */
  begin: number;
  /** Line index of the END marker. */
  end: number;
  /** The lines between the markers. */
  body: string[];
}

/** Finds a region in LF-normalized lines; throws on a missing, duplicate or misordered marker. */
export function findRegion(lines: string[], name: string): Region {
  const isBegin = (l: string) => {
    const t = l.trim();
    return t.startsWith(`<!-- BEGIN GENERATED: ${name} `) || t === `<!-- BEGIN GENERATED: ${name} -->`;
  };
  const isEnd = (l: string) => l.trim() === endMarker(name);
  const begins = lines.flatMap((l, i) => (isBegin(l) ? [i] : []));
  const ends = lines.flatMap((l, i) => (isEnd(l) ? [i] : []));
  if (begins.length === 0) throw new Error(`no "BEGIN GENERATED: ${name}" marker`);
  if (begins.length > 1) throw new Error(`${begins.length} "BEGIN GENERATED: ${name}" markers (lines ${begins.map((i) => i + 1).join(", ")})`);
  if (ends.length === 0) throw new Error(`no "END GENERATED: ${name}" marker`);
  if (ends.length > 1) throw new Error(`${ends.length} "END GENERATED: ${name}" markers (lines ${ends.map((i) => i + 1).join(", ")})`);
  const begin = begins[0]!;
  const end = ends[0]!;
  if (end < begin) throw new Error(`"END GENERATED: ${name}" (line ${end + 1}) comes before its BEGIN (line ${begin + 1})`);
  return { begin, end, body: lines.slice(begin + 1, end) };
}

/** Replaces a region's body (and normalizes its BEGIN line); returns LF text. */
export function replaceRegion(text: string, name: string, body: string): string {
  const lines = normalizeEol(text).split("\n");
  const r = findRegion(lines, name);
  const bodyLines = body === "" ? [] : body.replace(/\n$/, "").split("\n");
  return [...lines.slice(0, r.begin), beginMarker(name), ...bodyLines, ...lines.slice(r.end)].join("\n");
}

/**
 * A unified-style diff of two line lists with `context` lines around each
 * change, `-` for the current README and `+` for the generated text.
 * Empty when they are equal.
 */
export function lineDiff(current: string[], wanted: string[], context = 2): string {
  const n = current.length;
  const m = wanted.length;
  // LCS table from the end, so the walk below goes forward.
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = current[i] === wanted[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  // `at` is the 1-based line of the current region the op sits at.
  const ops: { op: " " | "-" | "+"; line: string; at: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && current[i] === wanted[j]) {
      ops.push({ op: " ", line: current[i]!, at: i + 1 });
      i++;
      j++;
    } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      // Deletions before insertions, as diff(1) prints them.
      ops.push({ op: "-", line: current[i]!, at: i + 1 });
      i++;
    } else {
      ops.push({ op: "+", line: wanted[j]!, at: i + 1 });
      j++;
    }
  }
  const changed = ops.map((o, k) => (o.op !== " " ? k : -1)).filter((k) => k >= 0);
  if (changed.length === 0) return "";
  const keep = new Set<number>();
  for (const k of changed) for (let c = k - context; c <= k + context; c++) if (c >= 0 && c < ops.length) keep.add(c);
  const out: string[] = [];
  let last = -2;
  for (let k = 0; k < ops.length; k++) {
    if (!keep.has(k)) continue;
    if (k !== last + 1) out.push(`@@ region line ${ops[k]!.at} @@`);
    out.push(`${ops[k]!.op}${ops[k]!.line}`);
    last = k;
  }
  return out.join("\n");
}

export interface RegionCheck {
  name: string;
  stale: boolean;
  diff: string;
}

/**
 * Applies the generated bodies. Returns the new text (LF) and, per region,
 * whether the README was stale and the diff from what it holds.
 */
export function applyRegions(text: string, bodies: Partial<Record<string, string>>): { text: string; checks: RegionCheck[] } {
  let out = normalizeEol(text);
  const checks: RegionCheck[] = [];
  for (const [name, body] of Object.entries(bodies)) {
    if (body === undefined) continue;
    const lines = out.split("\n");
    const before = findRegion(lines, name);
    const oldBegin = lines[before.begin]!.trim();
    out = replaceRegion(out, name, body);
    const after = findRegion(out.split("\n"), name);
    let diff = lineDiff(before.body, after.body);
    if (oldBegin !== beginMarker(name)) diff = `-${oldBegin}\n+${beginMarker(name)}${diff ? `\n${diff}` : ""}`;
    checks.push({ name, stale: diff !== "", diff });
  }
  return { text: out, checks };
}

/** Writes LF text back with the line endings the original file used. */
export const withEolOf = (original: string, text: string) => (original.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text);

// ---------------------------------------------------------------------------
// Compatibility matrix

const STATUS_LABEL: Record<Status, string> = { yes: "yes", partial: "partial", phase4: "Phase 4", internal: "internal" };

/** The audit's member kind: class (a capitalized function), function, object, or the primitive type. */
export function memberKind(name: string, type: string | undefined): string {
  if (type === "function") return /^[A-Z]/.test(name) ? "class" : "function";
  return type ?? "unknown";
}

const cell = (s: string) => s.replace(/\|/g, "\\|");
/** Code-point order, independent of the machine's locale. */
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface MatrixInput {
  audit: Pick<AuditResult, "deno" | "buno" | "findings" | "present">;
  members: Readonly<Record<string, MemberEntry>>;
  denoVersion: string;
}

/** The compat-matrix region body. Assumes classification and audit checks passed. */
export function renderMatrix({ audit, members, denoVersion }: MatrixInput): string {
  const names = audit.deno.names;
  const count = (s: Status) => names.filter((n) => members[n]?.status === s).length;
  const yes = count("yes");
  const partial = count("partial");
  const phase4 = count("phase4");
  const internal = count("internal");
  const lines: string[] = [
    "",
    `Deno ${denoVersion} exposes ${names.length} members on its namespace with every \`--unstable-*\` flag. ` +
      `buno implements ${audit.present} of them: ${yes} as Deno does, ${partial} with a documented difference, ` +
      `and ${internal === 1 ? "the `internal` key" : `${internal} internal keys`} (Deno's runtime internals, not public API). ` +
      `${phase4} are not implemented yet (Phase 4: unstable and legacy APIs); \`@swamp-club/buno/types\` still declares them, as types only.`,
    "",
    "Status and shape are measured by `bun run audit:surface` against Deno on every CI platform; " +
      "the area and notes come from `scripts/lib/compat-areas.ts`.",
    "",
    "| Area | Members | Yes | Partial | Not yet (Phase 4) | Internal |",
    "|---|---|---|---|---|---|",
  ];
  for (const area of AREAS) {
    const inArea = names.filter((n) => members[n]?.area === area);
    if (inArea.length === 0) continue;
    const c = (s: Status) => inArea.filter((n) => members[n]!.status === s).length;
    lines.push(`| ${area} | ${inArea.length} | ${c("yes")} | ${c("partial")} | ${c("phase4")} | ${c("internal")} |`);
  }
  lines.push(`| **all** | ${names.length} | ${yes} | ${partial} | ${phase4} | ${internal} |`);

  // Per-member shape differences the audit expects (unexpected ones fail before rendering).
  const shapeOf = (name: string): string => {
    if (members[name]?.status === "phase4") return "—";
    const diffs = audit.findings.filter((f) => f.key.startsWith(`${name}.`));
    if (diffs.length === 0) return "exact";
    const internalOnly = diffs.every((f) => f.reason?.startsWith("never:"));
    return `differs: ${diffs.map((f) => `\`${f.key.slice(name.length + 1)}\``).join(", ")}${internalOnly ? " (internal keys)" : ""}`;
  };
  lines.push(
    "",
    `<details><summary>All ${names.length} members</summary>`,
    "",
    "| Area | Member | Kind | Status | Shape | Notes |",
    "|---|---|---|---|---|---|",
  );
  for (const area of AREAS) {
    const inArea = names.filter((n) => members[n]?.area === area).sort(byCodePoint);
    for (const n of inArea) {
      const e = members[n]!;
      lines.push(
        `| ${area} | \`${n}\` | ${memberKind(n, audit.deno.members[n]?.type)} | ${STATUS_LABEL[e.status]} | ${cell(shapeOf(n))} | ${
          cell(e.note ?? "")
        } |`,
      );
    }
  }
  lines.push("", "</details>", "");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Conformance scorecard

/** The conformance-scorecard region body. Assumes `scorecardProblems` passed. */
export function renderScorecard(json: ScorecardJson): string {
  const sum = totals(json.subsystems);
  const xf = Object.values(sum.expectedFail).reduce((a, b) => a + b, 0);
  const sk = Object.values(sum.skipped).reduce((a, b) => a + b, 0);
  const m = json.meta;
  return [
    "",
    `Upstream Deno \`tests/unit\` at ${m["Deno tag"]} against buno on Bun ${m.runtime.bun.version} ` +
      `(${m.runtime.os}-${m.runtime.arch}, enforce mode, ${sum.files} allowlisted files): ` +
      `**${sum.passed} of ${sum.total} tests pass (${percent(sum.passed, sum.total)}%)**. ` +
      `The other ${xf + sk} are ${xf} expected failures and ${sk} skips, each a tagged manifest entry; ${sum.failed} fail.`,
    "",
    ...renderScoreTable(json.subsystems),
    "",
    "These are Linux x64 numbers. macOS and Windows differ slightly through platform-limited manifest entries " +
      "and upstream's own `ignore: Deno.build.os …` conditions; every CI platform uploads its own scorecard " +
      "(`.cache/conformance/scorecard.{md,json}`) as an artifact. Skips and expected failures count against the score.",
    "",
  ].join("\n");
}

