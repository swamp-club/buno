import { type Outcome, type TestRow, toTestRow } from "./types.ts";

/** Rows of a `tests` file (one JSON object per line); lines that are not test rows are counted, not thrown. */
export function parseTests(text: string): { rows: TestRow[]; bad: number } {
  const rows: TestRow[] = [];
  let bad = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row: TestRow | null = null;
    try {
      row = toTestRow(JSON.parse(line));
    } catch {
      row = null;
    }
    if (row) rows.push(row);
    else bad++;
  }
  return { rows, bad };
}

/** A data.get reply's content as text: files may come back base64-encoded. */
export function contentText(content: string | undefined, encoding: string | undefined): string {
  if (content === undefined) return "";
  if (encoding !== "base64") return content;
  const bin = atob(content);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export type RuntimeFilter = Outcome | "missing" | "any";

/** Ready-made views of a tests file. */
export const PRESETS = {
  all: { label: "All tests", deno: "any", buno: "any" },
  regressions: { label: "Pass in Deno, fail in buno", deno: "passed", buno: "failed" },
  missing: { label: "Pass in Deno, not reported by buno", deno: "passed", buno: "missing" },
  bunoOnly: { label: "Fail in Deno, pass in buno", deno: "failed", buno: "passed" },
  skipped: { label: "Skipped in either", deno: "any", buno: "any", skipped: true },
  failing: { label: "Fail in both", deno: "failed", buno: "failed" },
} as const satisfies Record<string, { label: string; deno: RuntimeFilter; buno: RuntimeFilter; skipped?: boolean }>;

export type Preset = keyof typeof PRESETS;

export interface TestFilter {
  deno: RuntimeFilter;
  buno: RuntimeFilter;
  /** Only tests either runtime skipped. */
  skipped?: boolean;
  /** Case-insensitive text in the file or test name. */
  text?: string;
}

/** "missing" leaves out repeat rows: the runtime did report that test, fewer times. */
const matches = (want: RuntimeFilter, got: Outcome | null, repeat: boolean) =>
  want === "any" || (want === "missing" ? got === null && !repeat : got === want);

export function filterTests(rows: TestRow[], f: TestFilter): TestRow[] {
  const text = f.text?.trim().toLowerCase();
  return rows.filter((r) =>
    matches(f.deno, r.deno, r.repeat === true) &&
    matches(f.buno, r.buno, r.repeat === true) &&
    (!f.skipped || r.deno === "skipped" || r.buno === "skipped") &&
    (!text || r.file.toLowerCase().includes(text) || r.name.toLowerCase().includes(text) ||
      r.dir.toLowerCase().includes(text))
  );
}

/** Counts per preset, for the filter buttons. */
export function presetCounts(rows: TestRow[]): Record<Preset, number> {
  const out = {} as Record<Preset, number>;
  for (const [k, p] of Object.entries(PRESETS) as [Preset, (typeof PRESETS)[Preset]][]) {
    out[k] = filterTests(rows, p).length;
  }
  return out;
}

/** One page of rows, and how many pages there are. */
export function pageOf<T>(rows: T[], page: number, size: number): { rows: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const p = Math.min(Math.max(0, page), pages - 1);
  return { rows: rows.slice(p * size, (p + 1) * size), page: p, pages };
}

/**
 * The version of a `tests` file a result belongs to: the `test` method writes
 * the file just before the result, so it is the newest version written at or
 * before the result.
 */
export function pickFileVersion(versions: { version: number; at: string }[], resultCreatedAt: string): number | null {
  let best: { version: number; at: string } | null = null;
  for (const v of versions) {
    if (v.at > resultCreatedAt) continue;
    if (!best || v.at > best.at) best = v;
  }
  return best?.version ?? null;
}
