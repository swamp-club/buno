import type { RepoResult } from "./types.ts";

export interface SkippedTest {
  dir: string;
  file: string;
  name: string;
  /** Each runtime's outcome: "skipped", "passed", "failed" or "not reported". */
  deno: string;
  buno: string;
}

export interface RepoSkips {
  repo: string;
  dataName: string;
  /** Skip counts from the run totals (every run has these). */
  denoSkipped: number;
  bunoSkipped: number;
  /** The skipped tests by name; empty when the run predates skip details. */
  tests: SkippedTest[];
  recorded: boolean;
  both: number;
  denoOnly: number;
  bunoOnly: number;
}

export interface SkipReport {
  repos: RepoSkips[];
  denoSkipped: number;
  bunoSkipped: number;
  /** Repositories with skips whose run did not record which tests. */
  unrecorded: number;
}

/** "deno: skipped, buno: not reported" → { deno: "skipped", buno: "not reported" } */
export function parseSkipMessage(message: string): { deno: string; buno: string } {
  const m = /^deno: (.+?), buno: (.+)$/.exec(message);
  return m ? { deno: m[1]!, buno: m[2]! } : { deno: "?", buno: "?" };
}

/** Every repository with a skip, most skips first. */
export function skipReport(results: RepoResult[]): SkipReport {
  const repos: RepoSkips[] = [];
  let denoSkipped = 0;
  let bunoSkipped = 0;
  let unrecorded = 0;
  for (const r of results) {
    denoSkipped += r.deno.skipped;
    bunoSkipped += r.buno.skipped;
    if (r.deno.skipped + r.buno.skipped === 0) continue;
    const tests = r.details
      .filter((d) => d.kind === "skipped")
      .map((d) => ({ dir: d.dir, file: d.file, name: d.name, ...parseSkipMessage(d.message) }));
    const recorded = r.detailsComplete;
    if (!recorded) unrecorded++;
    repos.push({
      repo: r.repo,
      dataName: r.dataName,
      denoSkipped: r.deno.skipped,
      bunoSkipped: r.buno.skipped,
      tests,
      recorded,
      both: tests.filter((t) => t.deno === "skipped" && t.buno === "skipped").length,
      denoOnly: tests.filter((t) => t.deno === "skipped" && t.buno !== "skipped").length,
      bunoOnly: tests.filter((t) => t.buno === "skipped" && t.deno !== "skipped").length,
    });
  }
  repos.sort((a, b) => b.denoSkipped + b.bunoSkipped - (a.denoSkipped + a.bunoSkipped) || a.repo.localeCompare(b.repo));
  return { repos, denoSkipped, bunoSkipped, unrecorded };
}
