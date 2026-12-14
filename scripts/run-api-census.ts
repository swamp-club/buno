#!/usr/bin/env bun
/**
 * Static API census of one Swamp extension (or a Swamp repo holding pulled
 * extensions): which `Deno.*` members, Node builtins and import forms it uses,
 * and which of those members buno lacks or implements with a difference
 * (scripts/lib/api-census.ts).
 *
 * 1. Discovers the entry points (scripts/lib/swamp-extension-runner.ts).
 * 2. direct: scans every source file under each extension's directory (tests,
 *    node_modules and dot-directories left out): the code its author wrote.
 * 3. transitive: bundles every entry with `run-swamp-extension.ts
 *    --bundle-only` in the bubblewrap sandbox, offline (Bun macros run at
 *    bundle time), and scans the bundles: everything that ships. Dependencies
 *    must already be in --cache-dir (`run-swamp-extension.ts --prepare-only`
 *    with the same cache).
 * 4. gaps: members used anywhere whose README matrix status is not `yes`.
 *
 * No extension code runs, except Bun macros in the sandbox.
 *
 * Usage:
 *   bun scripts/run-api-census.ts <path> --cache-dir <dir> [--work-dir <dir>] [--no-sandbox] [--json]
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { emptyScan, type Gap, gapsOf, memberStatus, type MemberStatus, mergeScans, type ScanResult, scanCode } from "./lib/api-census.ts";
import { removeBestEffort } from "./lib/fs_retry.ts";
import { bwrapAvailable, sandboxCommand } from "./lib/sandbox.ts";
import { discoverFromPath, type DiscoveryProblem } from "./lib/swamp-extension-runner.ts";

const REPO = resolve(import.meta.dir, "..");
const RUNNER = join(REPO, "scripts", "run-swamp-extension.ts");
const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const TEST_FILE = /(?:_test|\.test|\.spec)\.[cm]?[jt]sx?$/;

export interface CensusReport {
  ok: boolean;
  target: string;
  runtime: { bun: string };
  entries: number;
  built: number;
  sourceFiles: number;
  /** Discovery and bundling failures. */
  failures: { label: string; stage: string; error: string }[];
  direct: ScanResult;
  transitive: ScanResult;
  gaps: Gap[];
  /** The README matrix status of every member used, direct or transitive. */
  memberStatus: Record<string, MemberStatus>;
  perEntry: { label: string; kind: string; bundleBytes: number; deno: Record<string, number> }[];
  durationMs: number;
  error?: { stage: string; message: string };
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  let names: import("node:fs").Dirent[];
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of names) {
    if (d.name.startsWith(".") || d.name === "node_modules") continue;
    const p = join(dir, d.name);
    if (d.isDirectory()) sourceFiles(p, out);
    else if (d.isFile() && SOURCE_EXT.has(extname(d.name)) && !TEST_FILE.test(d.name) && !d.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function loaderOf(path: string): "ts" | "tsx" | "js" | "jsx" {
  const ext = extname(path);
  return ext === ".tsx" ? "tsx" : ext === ".jsx" ? "jsx" : ext === ".js" || ext === ".mjs" || ext === ".cjs" ? "js" : "ts";
}

interface BundleReport {
  ok?: boolean;
  error?: { stage?: string; message?: string };
  built?: { relLabel: string; kind: string; bundlePath: string; bundleBytes: number }[];
  failures?: { label?: string; stage?: string; error?: string }[];
}

export async function census(
  target: string,
  options: { cacheDir: string; workDir?: string; sandbox?: boolean },
): Promise<CensusReport> {
  const started = performance.now();
  const report: CensusReport = {
    ok: false,
    target,
    runtime: { bun: Bun.version },
    entries: 0,
    built: 0,
    sourceFiles: 0,
    failures: [],
    direct: emptyScan(),
    transitive: emptyScan(),
    gaps: [],
    memberStatus: {},
    perEntry: [],
    durationMs: 0,
  };
  const finish = () => {
    report.gaps = gapsOf(report.direct, report.transitive);
    for (const m of new Set([...Object.keys(report.direct.deno), ...Object.keys(report.transitive.deno)])) {
      report.memberStatus[m] = memberStatus(m).status;
    }
    report.durationMs = Math.round(performance.now() - started);
    return report;
  };

  const problems: DiscoveryProblem[] = [];
  let entries: ReturnType<typeof discoverFromPath>;
  try {
    entries = discoverFromPath(target, problems);
  } catch (err) {
    report.error = { stage: "discover", message: String((err as Error)?.message ?? err) };
    return finish();
  }
  report.failures.push(...problems.map((p) => ({ label: p.manifestPath, stage: "discover", error: p.error })));
  report.entries = entries.length;
  if (entries.length === 0) {
    report.error = { stage: "discover", message: `No Swamp extension entrypoints found for: ${target}` };
    return finish();
  }

  // direct: the extensions' own sources.
  const files = [...new Set(entries.map((e) => e.extensionDir))].flatMap((d) => sourceFiles(d));
  const unique = [...new Set(files)];
  report.sourceFiles = unique.length;
  report.direct = mergeScans(unique.map((f) => scanCode(readFileSync(f, "utf8"), loaderOf(f))));

  // transitive: the bundles, built offline in the sandbox.
  const work = options.workDir ? resolve(options.workDir) : mkdtempSync(join(tmpdir(), "buno-census-"));
  mkdirSync(work, { recursive: true });
  mkdirSync(resolve(options.cacheDir), { recursive: true });
  try {
    const cmd = [process.execPath, RUNNER, resolve(target), "--bundle-only", "--json", "--work-dir", join(work, "bundle"), "--cache-dir", resolve(options.cacheDir)];
    const sandboxed = options.sandbox !== false;
    if (sandboxed && !bwrapAvailable()) throw new Error("bwrap (bubblewrap) is not installed: install it, or pass --no-sandbox");
    const writable = [work, resolve(options.cacheDir)].filter((p, i, all) => !all.slice(0, i).some((q) => p === q || p.startsWith(`${q}/`)));
    const argv = sandboxed ? sandboxCommand(cmd, { writable, readOnly: [resolve(target)], cwd: REPO }) : cmd;
    const proc = Bun.spawn(argv, { cwd: REPO, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    let bundled: BundleReport | undefined;
    try {
      bundled = stdout.trim() ? (JSON.parse(stdout) as BundleReport) : undefined;
    } catch {
      bundled = undefined;
    }
    if (!bundled) {
      report.error = { stage: "bundle", message: `bundler gave no report (exit ${proc.exitCode}): ${stderr.trim().split("\n").slice(-20).join("\n")}` };
      return finish();
    }
    if (bundled.error) {
      report.error = { stage: String(bundled.error.stage ?? "bundle"), message: String(bundled.error.message ?? "") };
    }
    // Discovery problems were already listed above from our own discovery.
    report.failures.push(
      ...(bundled.failures ?? [])
        .filter((f) => f.stage !== "discover")
        .map((f) => ({ label: String(f.label ?? ""), stage: String(f.stage ?? "bundle"), error: String(f.error ?? "") })),
    );
    const scans: ScanResult[] = [];
    for (const b of bundled.built ?? []) {
      const scan = scanCode(readFileSync(b.bundlePath, "utf8"), "js");
      scans.push(scan);
      report.perEntry.push({ label: b.relLabel, kind: b.kind, bundleBytes: b.bundleBytes, deno: scan.deno });
    }
    report.built = scans.length;
    report.transitive = mergeScans(scans);
    report.ok = !report.error && report.failures.length === 0;
    return finish();
  } finally {
    if (!options.workDir) removeBestEffort(work);
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "cache-dir": { type: "string" },
      "work-dir": { type: "string" },
      "no-sandbox": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });
  if (values.help || positionals.length !== 1 || !values["cache-dir"]) {
    console.log("Usage: bun scripts/run-api-census.ts <path> --cache-dir <dir> [--work-dir <dir>] [--no-sandbox] [--json]");
    process.exit(values.help ? 0 : 2);
  }
  const report = await census(positionals[0]!, {
    cacheDir: values["cache-dir"],
    workDir: values["work-dir"],
    sandbox: !values["no-sandbox"],
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${report.target}: ${report.entries} entries, ${report.built} bundled, ${report.sourceFiles} source files`);
    const top = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(", ");
    console.log(`  direct Deno members: ${top(report.direct.deno) || "(none)"}`);
    console.log(`  transitive Deno members: ${top(report.transitive.deno) || "(none)"}`);
    for (const g of report.gaps) console.log(`  gap: Deno.${g.member} [${g.status}] (${g.where}, ${g.uses} uses)${g.note ? ` — ${g.note}` : ""}`);
    for (const f of report.failures) console.log(`  FAIL [${f.stage}] ${f.label}: ${f.error.split("\n")[0]}`);
    if (report.error) console.log(`  ERROR [${report.error.stage}] ${report.error.message}`);
  }
  process.exit(report.error ? 1 : 0);
}
