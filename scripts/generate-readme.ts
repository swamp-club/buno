#!/usr/bin/env bun
/**
 * Regenerates the README's generated regions, or checks them (`--check`).
 *
 * - `compat-matrix`: every member of Deno 2.9.8's namespace with its area,
 *   kind, status, shape and notes. Status and shape come from the surface
 *   audit (scripts/lib/surface.ts, so `deno` must be on PATH or given with
 *   `--deno`); area and notes from scripts/lib/compat-areas.ts. Refused
 *   when the audit is not clean (unexpected or stale EXPECTED entries), a
 *   Deno member is unclassified, an entry names a member Deno lacks, or an
 *   entry's status disagrees with the audit. The member list is the same on
 *   Linux, macOS and Windows, so this region can be checked on all three.
 * - `conformance-scorecard`: the per-subsystem table from a conformance
 *   scorecard.json (default `.cache/conformance/scorecard.json`, written by
 *   `bun run test:conformance`), rendered by the runner's own
 *   `renderScoreTable`. Refused unless the run was complete, in enforce
 *   mode, with zero failures, against the current manifest (SHA-256) and
 *   Deno tag, on linux-x64 (the README quotes Linux x64 numbers), and in
 *   the current format (`meta.runtime`; a scorecard from before it, with
 *   `meta.bun` / `meta.platform`, is refused as old-format).
 *
 * Output is deterministic (no dates or revisions), so regenerating twice
 * changes nothing, and `--check` compares with CRLF folded to LF.
 * Region markers and replacement: scripts/lib/readme.ts.
 *
 * Usage:
 *   bun scripts/generate-readme.ts [--check] [--section matrix|scorecard]...
 *       [--scorecard <path>] [--readme <path>] [--deno <bin>]
 *   --check      exit 1, printing a diff per stale region, instead of writing
 *   --section    only this region (repeatable; default both)
 *   --scorecard  the scorecard.json to quote (e.g. the Linux CI artifact)
 *   --readme     the file to update (default README.md)
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { auditProblems, classificationProblems, MEMBERS } from "./lib/compat-areas.ts";
import { applyRegions, renderMatrix, renderScorecard, withEolOf } from "./lib/readme.ts";
import { manifestDigest, type ScorecardJson, scorecardProblems } from "./lib/scorecard.ts";
import { PHASE4, runAudit } from "./lib/surface.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const options = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]!] : []));
const option = (n: string) => options(n)[0];
const check = argv.includes("--check");
const readmePath = resolve(option("--readme") ?? join(repo, "README.md"));
const scorecardPath = resolve(option("--scorecard") ?? join(repo, ".cache", "conformance", "scorecard.json"));
const denoBin = option("--deno") ?? "deno";
/** A path for messages: repo-relative inside the repo, absolute outside it. */
const shown = (p: string) => {
  const r = relative(repo, p);
  return r && !r.startsWith("..") && !isAbsolute(r) ? r : p;
};

const SECTIONS = { matrix: "compat-matrix", scorecard: "conformance-scorecard" } as const;
type Section = keyof typeof SECTIONS;
const requested = options("--section");
for (const s of requested) {
  if (!(s in SECTIONS)) {
    console.error(`generate-readme: unknown --section ${s} (matrix or scorecard)`);
    process.exit(2);
  }
}
const sections = (requested.length ? [...new Set(requested)] : Object.keys(SECTIONS)) as Section[];

const manifestText = readFileSync(join(repo, "conformance", "deno-unit-manifest.json"), "utf8");
const manifest = JSON.parse(manifestText) as { deno: string };

function fail(what: string, problems: string[]): never {
  console.error(`generate-readme: cannot render ${what}:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}

function matrixBody(): string {
  const audit = runAudit(repo, denoBin);
  if (audit.unexpected.length || audit.stale.length) {
    fail("the compatibility matrix: the surface audit is not clean (run bun run audit:surface)", [
      ...audit.unexpected.map((f) => `unexpected: ${f.key}: ${f.detail}`),
      ...audit.stale.map((k) => `stale EXPECTED entry: ${k}`),
    ]);
  }
  const missing = new Map(
    audit.findings.filter((f) => f.key.startsWith("missing:")).map((f) => [f.key.slice(8), f.reason] as const),
  );
  const problems = [
    ...classificationProblems(audit.deno.names),
    ...auditProblems(audit.deno.names, missing, PHASE4),
  ];
  if (problems.length) fail("the compatibility matrix", problems);
  return renderMatrix({ audit, members: MEMBERS, denoVersion: manifest.deno.replace(/^v/, "") });
}

function scorecardBody(): string {
  if (!existsSync(scorecardPath)) {
    fail("the conformance scorecard", [
      `${shown(scorecardPath)} does not exist: run bun run test:conformance on Linux x64 ` +
      `(or pass --scorecard <the Linux CI artifact's scorecard.json>)`,
    ]);
  }
  const json = JSON.parse(readFileSync(scorecardPath, "utf8")) as ScorecardJson;
  const problems = scorecardProblems(json, { denoTag: manifest.deno, manifestSha256: manifestDigest(manifestText) });
  if (problems.length) fail(`the conformance scorecard from ${shown(scorecardPath)}`, problems);
  return renderScorecard(json);
}

if (!existsSync(readmePath)) fail("anything", [`${readmePath} does not exist`]);
const original = readFileSync(readmePath, "utf8");
const bodies: Record<string, string> = {};
for (const s of sections) bodies[SECTIONS[s]] = s === "matrix" ? matrixBody() : scorecardBody();

let result: ReturnType<typeof applyRegions>;
try {
  result = applyRegions(original, bodies);
} catch (e) {
  fail(`into ${shown(readmePath)}`, [(e as Error).message]);
}

const name = shown(readmePath);
const stale = result.checks.filter((c) => c.stale);
if (check) {
  for (const c of result.checks) {
    console.log(`${c.stale ? "STALE" : "ok   "} ${name}: ${c.name}`);
    if (c.stale) console.log(c.diff.split("\n").map((l) => `    ${l}`).join("\n"));
  }
  if (stale.length) {
    console.log(`generate-readme: ${stale.length} region(s) out of date; run bun run docs:readme`);
    process.exit(1);
  }
  console.log("generate-readme: up to date");
} else {
  if (stale.length) writeFileSync(readmePath, withEolOf(original, result.text));
  for (const c of result.checks) console.log(`${c.stale ? "updated   " : "unchanged "} ${name}: ${c.name}`);
}
