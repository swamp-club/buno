#!/usr/bin/env bun
/**
 * Opt-in `Deno.bench` runner for Bun (the analog of `deno bench`).
 *
 *   bun scripts/bench.ts [--json] [--filter <text|/regex/>] [files or dirs...]
 *
 * Installs the polyfill, enables `Deno.bench` registration (src/bench.ts),
 * imports each bench file in turn and runs its benches with Deno 2.9.8's
 * selection and measurement rules. Directories (default: the current one)
 * are searched for `*_bench`, `*.bench` and `bench` modules like `deno
 * bench` does. Exits 1 on any failure or when `only` was used.
 */

import "../src/polyfill.ts";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { runBenchmarks } from "../src/bench.ts";

const argv = process.argv.slice(2);
let json = false;
let filter: string | undefined;
const targets: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--json") json = true;
  else if (a === "--filter") filter = argv[++i];
  else if (a.startsWith("--filter=")) filter = a.slice("--filter=".length);
  else if (a === "-h" || a === "--help") {
    console.log("usage: bun scripts/bench.ts [--json] [--filter <text|/regex/>] [files or dirs...]");
    process.exit(0);
  } else targets.push(a);
}
if (targets.length === 0) targets.push(".");

const BENCH_FILE = /(?:^|[/\\])(?:[^/\\]*[_.])?bench\.(?:ts|tsx|mts|js|jsx|mjs)$/;
const files: string[] = [];
for (const target of targets) {
  const abs = resolve(target);
  if (statSync(abs).isDirectory()) {
    const glob = new Bun.Glob("**/*.{ts,tsx,mts,js,jsx,mjs}");
    const found = [...glob.scanSync({ cwd: abs, absolute: true })]
      .filter((f) => BENCH_FILE.test(f) && !/[/\\]node_modules[/\\]/.test(f))
      .sort();
    files.push(...found);
  } else {
    files.push(abs);
  }
}
if (files.length === 0) {
  console.error("error: No bench modules found");
  process.exit(1);
}

const report = await runBenchmarks(files, { json, filter });
if (report.error) {
  console.error(`error: ${report.error}`);
}
process.exit(report.exitCode);
