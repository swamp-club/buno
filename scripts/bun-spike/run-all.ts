/**
 * Runs every `bNN-*.ts` spike script in its own bun process, collects the
 * results, writes `results/<platform>-<arch>[-musl]-bun<version>.json`, and prints a
 * Markdown summary table.
 *
 *   bun scripts/bun-spike/run-all.ts            # all rows
 *   bun scripts/bun-spike/run-all.ts --only b04 # one or more rows (comma-separated); never writes results
 *   bun scripts/bun-spike/run-all.ts --no-write # don't write the results file
 *
 * Exit status is 1 only when a script ERRORs (crash, timeout, unparsable
 * output). A FAIL is a finding about Bun, not a harness error.
 */
import { readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { captureOutput, drainOutput, RESULT_MARKER, type RowResult, type Status } from "./lib.ts";

const here = import.meta.dir;
const args = process.argv.slice(2);
const onlyIdx = args.indexOf("--only");
const onlyArg = onlyIdx >= 0 ? args[onlyIdx + 1] : undefined;
if (onlyIdx >= 0 && (!onlyArg || onlyArg.startsWith("--"))) {
  console.error("--only needs a comma-separated list of rows, e.g. --only b04,b07");
  process.exit(2);
}
const only = onlyArg
  ?.split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const write = !only && !args.includes("--no-write");

/** Per-script wall-clock limits; the default covers most rows. */
const LIMITS: Record<string, number> = { b04: 240_000, b07: 180_000, b08: 180_000, b15: 600_000 };
const DEFAULT_LIMIT = 90_000;

type Verdict = Status | "PARTIAL" | "ERROR";

interface ScriptOutcome {
  script: string;
  id: string;
  verdict: Verdict;
  ms: number;
  result?: RowResult;
  error?: string;
  stderrTail?: string;
}

const scripts = readdirSync(here)
  .filter((f) => /^b\d{2}-.*\.ts$/.test(f))
  .sort()
  .filter((f) => !only || only.some((o) => f.startsWith(o)));

if (scripts.length === 0) {
  console.error(`no spike scripts match ${onlyArg ?? "(all)"}`);
  process.exit(2);
}

function verdictOf(r: RowResult): Verdict {
  const s = r.checks.map((c) => c.status);
  const has = (x: Status) => s.includes(x);
  if (s.length === 0) return "ERROR";
  if (has("FAIL")) return has("PASS") || has("INFO") ? "PARTIAL" : "FAIL";
  if (has("PASS")) return "PASS";
  if (has("INFO")) return "INFO";
  return "SKIP";
}

async function runScript(script: string): Promise<ScriptOutcome> {
  const id = script.slice(0, 3);
  const limit = LIMITS[id] ?? DEFAULT_LIMIT;
  const start = performance.now();
  const proc = Bun.spawn([process.execPath, join(here, script)], {
    cwd: here,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, limit);
  const output = captureOutput(proc);
  await proc.exited;
  clearTimeout(timer);
  const [stdout, stderr] = await drainOutput(output);
  const ms = Math.round(performance.now() - start);
  const stderrTail = stderr.trim().split("\n").slice(-15).join("\n") || undefined;
  if (timedOut) return { script, id, verdict: "ERROR", ms, error: `timed out after ${limit} ms`, stderrTail };
  const line = stdout.split("\n").find((l) => l.startsWith(RESULT_MARKER));
  if (!line) {
    return { script, id, verdict: "ERROR", ms, error: `no result line (exit ${proc.exitCode ?? proc.signalCode})`, stderrTail };
  }
  try {
    const result = JSON.parse(line.slice(RESULT_MARKER.length)) as RowResult;
    return { script, id, verdict: verdictOf(result), ms, result, stderrTail };
  } catch (e) {
    return { script, id, verdict: "ERROR", ms, error: `bad result JSON: ${String(e)}`, stderrTail };
  }
}

async function libc(): Promise<string> {
  if (process.platform !== "linux") return "n/a";
  try {
    const p = Bun.spawnSync(["ldd", "--version"], { stderr: "pipe" });
    const text = (p.stdout.toString() + p.stderr.toString()).split("\n")[0] ?? "";
    return /musl/i.test(text) ? "musl" : /glibc|GNU libc/i.test(text) ? `glibc ${text.match(/(\d+\.\d+)\s*$/)?.[1] ?? ""}`.trim() : text;
  } catch {
    return "unknown";
  }
}

const outcomes: ScriptOutcome[] = [];
for (const script of scripts) {
  process.stderr.write(`running ${script} ... `);
  const o = await runScript(script);
  process.stderr.write(`${o.verdict} (${(o.ms / 1000).toFixed(1)} s)\n`);
  outcomes.push(o);
}

const env = {
  bun: Bun.version,
  revision: Bun.revision,
  platform: process.platform,
  arch: process.arch,
  libc: await libc(),
  date: new Date().toISOString(),
};

const summarize = (o: ScriptOutcome): string => {
  if (o.error) return o.error;
  const checks = o.result?.checks ?? [];
  const counts = (["PASS", "FAIL", "INFO", "SKIP"] as const)
    .map((s) => [s, checks.filter((c) => c.status === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(", ");
  const failed = checks.filter((c) => c.status === "FAIL").map((c) => c.name);
  return failed.length ? `${counts}; failed: ${failed.join("; ")}` : counts;
};

const md = [
  `Bun ${env.bun} (${env.revision.slice(0, 9)}), ${env.platform}-${env.arch}${env.libc !== "n/a" ? `, ${env.libc}` : ""}`,
  "",
  "| Row | Title | Verdict | Checks |",
  "|---|---|---|---|",
  ...outcomes.map((o) => `| ${o.id.toUpperCase()} | ${o.result?.title ?? o.script} | ${o.verdict} | ${summarize(o).replaceAll("|", "\\|")} |`),
].join("\n");

console.log(md);

for (const o of outcomes.filter((x) => x.verdict === "ERROR")) {
  console.error(`\n--- ${o.script}: ${o.error}\n${o.stderrTail ?? ""}`);
}

if (write) {
  const libcSuffix = env.libc === "musl" ? "-musl" : "";
  const file = join(here, "results", `${env.platform}-${env.arch}${libcSuffix}-bun${env.bun}.json`);
  // Normalize machine-specific paths so the committed evidence is portable. Paths appear in the JSON
  // text as written, JSON-escaped (Windows backslashes are doubled) and with forward slashes (file URLs).
  const repo = join(here, "..", "..");
  const normalize = (text: string, path: string, token: string) => {
    let out = text;
    for (const form of new Set([JSON.stringify(path).slice(1, -1), path, path.replaceAll("\\", "/")])) out = out.replaceAll(form, token);
    return out;
  };
  // Resolved forms first: on macOS tmpdir() is /var/folders/... but children often report /private/var/folders/...,
  // which would otherwise normalize to "/private<tmp>".
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  let json = JSON.stringify({ env, rows: outcomes }, null, 2);
  for (const [path, token] of [[repo, "<repo>"], [tmpdir(), "<tmp>"], [homedir(), "~"]] as const) {
    json = normalize(json, real(path), token);
    json = normalize(json, path, token);
  }
  await Bun.write(file, json + "\n");
  console.error(`\nwrote ${file}`);
}

process.exit(outcomes.some((o) => o.verdict === "ERROR") ? 1 : 0);
