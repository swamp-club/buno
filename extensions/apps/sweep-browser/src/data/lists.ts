import type { ExtensionResult, RepoResult } from "./types.ts";

export const ANY = "__any";

export interface ExtensionFilter {
  outcome: string;
  stage: string;
  text: string;
}

export type ExtensionSort = "extension" | "outcome" | "durationMs" | "loaded";

export function filterExtensions(rows: ExtensionResult[], f: ExtensionFilter): ExtensionResult[] {
  const text = f.text.trim().toLowerCase();
  return rows.filter((r) =>
    (f.outcome === ANY || r.outcome === f.outcome) &&
    (f.stage === ANY || (r.failedStage ?? "") === f.stage) &&
    (!text || r.extension.toLowerCase().includes(text) || (r.error ?? "").toLowerCase().includes(text))
  );
}

export function sortExtensions(rows: ExtensionResult[], key: ExtensionSort, desc: boolean): ExtensionResult[] {
  const val = (r: ExtensionResult): string | number =>
    key === "extension" ? r.extension : key === "outcome" ? r.outcome : key === "loaded" ? r.loaded.length : r.durationMs;
  return sortBy(rows, val, desc, (r) => r.extension);
}

export interface RepoFilter {
  outcome: string;
  /** "regressions", "skips", "groupErrors" or ANY. */
  has: string;
  text: string;
}

export type RepoSort = "repo" | "outcome" | "problems" | "regressions" | "missingInBuno" | "skipped" | "durationMs" | "denoPassed";

export const problems = (r: RepoResult) => r.regressions + r.missingInBuno;

export function filterRepos(rows: RepoResult[], f: RepoFilter): RepoResult[] {
  const text = f.text.trim().toLowerCase();
  return rows.filter((r) =>
    (f.outcome === ANY || r.outcome === f.outcome) &&
    (f.has === ANY ||
      (f.has === "regressions" && problems(r) > 0) ||
      (f.has === "skips" && r.deno.skipped + r.buno.skipped > 0) ||
      (f.has === "groupErrors" && r.groupErrors.length > 0)) &&
    (!text || r.repo.toLowerCase().includes(text) || r.extensions.some((e) => e.toLowerCase().includes(text)))
  );
}

export function sortRepos(rows: RepoResult[], key: RepoSort, desc: boolean): RepoResult[] {
  const val = (r: RepoResult): string | number => {
    switch (key) {
      case "repo":
        return r.repo;
      case "outcome":
        return r.outcome;
      case "problems":
        return problems(r);
      case "skipped":
        return r.deno.skipped + r.buno.skipped;
      case "denoPassed":
        return r.deno.passed;
      default:
        return r[key];
    }
  };
  return sortBy(rows, val, desc, (r) => r.repo);
}

function sortBy<T>(rows: T[], val: (t: T) => string | number, desc: boolean, tie: (t: T) => string): T[] {
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return c !== 0 ? c * dir : tie(a).localeCompare(tie(b));
  });
}
