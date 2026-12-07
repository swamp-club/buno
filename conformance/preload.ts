/**
 * Conformance-only preload for upstream Deno unit tests.
 *
 * Loaded by scripts/run-deno-conformance.ts as
 *   bun test --preload <abs>/conformance/preload.ts --timeout 60000 ./tests/unit/<file>
 * with one file per process. It:
 * - installs the polyfill;
 * - applies conformance/deno-unit-manifest.json to every Deno.test
 *   registration: tests outside the file's name filter are dropped, `skip`
 *   entries become test.skip, `expected-fail` entries become test.failing;
 * - gives every test the harness timeout (upstream sets none);
 * - points Deno.execPath() at the compiled `deno eval` / `deno run` launcher
 *   (conformance/deno_cli.ts). The shim itself keeps reporting the real
 *   executable; this override exists only here.
 *
 * Inputs (environment, set by the runner):
 *   BUNO_CONFORMANCE_MANIFEST  absolute path of the manifest
 *   BUNO_CONFORMANCE_FILE      allowlisted file name, e.g. "error_test.ts"
 *   BUNO_CONFORMANCE_DENO_BIN  absolute path of the compiled launcher
 *   BUNO_CONFORMANCE_POLYFILL  src/polyfill.ts, which the launcher has Workers preload
 *   BUNO_CONFORMANCE_TIMEOUT   per-test timeout in ms (default 60000)
 *   BUNO_CONFORMANCE_RUN_SKIPPED  "1" to run `skip` entries except permission-model
 */

import "./env_reset.ts";
import "../src/polyfill.ts";
import { readFileSync } from "node:fs";
import { setTestRegistrationHook } from "../src/test.ts";
import { type Manifest, ruleFor } from "./manifest.ts";

function denoGlobal(): Record<string, unknown> {
  return (globalThis as unknown as { Deno: Record<string, unknown> }).Deno;
}

const env = process.env;
const manifestPath = env.BUNO_CONFORMANCE_MANIFEST;
const fileName = env.BUNO_CONFORMANCE_FILE;

if (manifestPath && fileName) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  const entry = manifest.files[fileName];
  if (!entry) throw new Error(`conformance preload: ${fileName} is not in the manifest`);

  const filter = entry.filter ? new RegExp(entry.filter) : undefined;
  const timeout = Number(env.BUNO_CONFORMANCE_TIMEOUT ?? 60_000);
  const runSkipped = env.BUNO_CONFORMANCE_RUN_SKIPPED === "1";

  setTestRegistrationHook((t) => {
    if (filter && !filter.test(t.name)) return "drop";
    t.timeout ??= timeout;
    const rule = ruleFor(entry, t.name);
    if (!rule) return "run";
    if (rule.status === "expected-fail") return "failing";
    if (runSkipped && rule.tag !== "permission-model") return "run";
    return "skip";
  });
}

const launcher = env.BUNO_CONFORMANCE_DENO_BIN;
if (launcher) {
  Object.defineProperty(denoGlobal(), "execPath", {
    value: () => launcher,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
