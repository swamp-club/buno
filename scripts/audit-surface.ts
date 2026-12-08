#!/usr/bin/env bun
/**
 * Deno namespace surface audit.
 *
 * Dumps the `Deno` namespace on Deno 2.9.8 (with every `--unstable-*` flag
 * that adds members, giving 136 names)
 * and on Bun with `./src/polyfill.ts` preloaded, then compares:
 *   - `Object.getOwnPropertyNames(Deno)` and the order of shared names;
 *   - each member's descriptor (data or accessor, writable, enumerable,
 *     configurable, getter/setter presence);
 *   - each member's type, function `length`, own static keys, and for
 *     classes the prototype's own keys (symbols included);
 *   - the own keys of namespace objects (`env`, `errors`, `build`, …) and
 *     the prototype keys of instances (`stdin`, `stdout`, `permissions`, …).
 *
 * Every difference must be listed in EXPECTED (scripts/lib/surface.ts) with
 * a reason naming the phase that closes it, or saying it never will;
 * anything else fails the audit, and so does an EXPECTED entry that no
 * longer matches (so the list cannot go stale). The dump, comparison and
 * table live in scripts/lib/surface.ts, shared with scripts/generate-readme.ts.
 *
 * Usage: bun scripts/audit-surface.ts [--json <file>] [--deno <bin>] [--verbose]
 *   --json  writes {deno, buno, findings, unexpected, stale}; each finding
 *           carries its EXPECTED `reason` (absent when unexpected)
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runAudit } from "./lib/surface.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const denoBin = option("--deno") ?? "deno";
const jsonOut = option("--json");
const verbose = argv.includes("--verbose");

const { deno, buno, findings, unexpected, stale, byReason, present } = runAudit(repo, denoBin);

console.log(
  `audit-surface: Deno 2.9.8 has ${deno.names.length} names (+${deno.symbols.length} symbols); ` +
    `buno has ${present} of them, ${buno.names.length - present} extra`,
);
for (const [reason, keys] of byReason) {
  console.log(`  expected, ${reason}: ${keys.length}${verbose ? `\n    ${keys.join("\n    ")}` : ""}`);
}

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ deno, buno, findings, unexpected, stale }, null, 2) + "\n");
}

if (unexpected.length > 0 || stale.length > 0) {
  for (const f of unexpected) console.log(`- unexpected: ${f.key}: ${f.detail}`);
  for (const k of stale) console.log(`- stale EXPECTED entry (no longer differs): ${k}`);
  console.log("audit-surface: FAILED");
  process.exit(1);
}
console.log("audit-surface: OK");
