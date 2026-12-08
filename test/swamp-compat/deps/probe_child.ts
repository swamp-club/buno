// Child process for the Swamp dependency sweep (scripts/run-swamp-deps.ts).
//
// The runner copies this file and probes.ts into the install directory
// (.cache/swamp-deps/_sweep/) and runs it there, so bare specifiers resolve
// from the installed node_modules exactly as Swamp's import map resolves
// them: on Bun by its own resolver, on Deno through the package.json next to
// node_modules (`--node-modules-dir=manual`).
//
//   bun --preload <buno>/src/polyfill.ts probe_child.ts <probe> [args...]   (buno)
//   bun probe_child.ts <probe> [args...]                                    (bare Bun)
//   deno run -A --node-modules-dir=manual probe_child.ts <probe> [args...]  (reference)
//
// Output protocol, one line each on stdout:
//   SWEEP-START {"tmp": ..., "tmpReal": ...}   before the import
//   SWEEP {"imported": ..., "smoke": ..., "value": ...}   after the smoke
//   SWEEP-TOUCHED {...}   once, as the child ends, only with SWEEP_RECORD=1 under buno
//
// Then the child exits through Deno.exit(0) (process.exit on bare Bun),
// unless the probe is a liveness probe that must let the process end on its
// own. A probe with `exits` ends the process inside its smoke, so it never
// prints the SWEEP line.
//
// SWEEP_RECORD=1 wraps the real buno namespace in a recording Proxy for the
// informational report. The pass/fail verdict never comes from a recording
// run: the Proxy only wraps the plain data namespaces (build, version,
// errors) one level down, and never a property whose descriptor is
// non-configurable and non-writable (a Proxy must return that exact value).

// deno-lint-ignore-file no-explicit-any

import { mkdtempSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { PROBES } from "./probes.ts";

const g = globalThis as any;
const argv: string[] = g.Deno ? [...g.Deno.args] : process.argv.slice(2);
const name = argv[0] ?? "";
const probe = PROBES[name];
const emit = (tag: string, value: unknown) => writeSync(1, `${tag} ${JSON.stringify(value)}\n`);

if (!probe) {
  emit("SWEEP", { imported: false, importError: `unknown probe ${JSON.stringify(name)}` });
  process.exit(1);
}

const recorder = process.env.SWEEP_RECORD === "1" && g.Bun && g.Deno ? installRecorder() : undefined;

const tmp = mkdtempSync(join(tmpdir(), "buno-sweep-"));
emit("SWEEP-START", { tmp, tmpReal: realpathSync(tmp) });

const out: Record<string, unknown> = {};
let mod: unknown;
try {
  mod = await import(probe.spec);
  out.imported = true;
} catch (e: any) {
  out.imported = false;
  out.importError = `${e?.name}: ${e?.message}`.slice(0, 600);
}
if (out.imported && probe.smoke) {
  try {
    out.value = await probe.smoke(mod, { tmp, imp: (s: string) => import(s) });
    out.smoke = "ok";
  } catch (e: any) {
    out.smoke = `error: ${e?.name}: ${e?.message}`.slice(0, 600);
    out.stack = String(e?.stack ?? "").split("\n").slice(0, 8).join("\n");
  }
}
emit("SWEEP", out);
try {
  rmSync(tmp, { recursive: true, force: true });
} catch {
  // the runner removes it
}
// The child's own exit is not the probe's.
recorder?.stop();
if (!probe.liveness) {
  // Explicitly, not only from the unload listener: a dependency's unload
  // listener that throws would otherwise cost the report.
  recorder?.flush();
  (g.Deno?.exit ?? process.exit)(0);
}

/** Records Deno member accesses until `stop()`; `flush()` prints the SWEEP-TOUCHED line once. */
function installRecorder(): { stop: () => void; flush: () => void } {
  const real = g.Deno;
  const touched = new Map<string, { kinds: Set<string>; missing: boolean }>();
  let recording = true;
  const note = (path: string, kind: string, missing: boolean) => {
    if (!recording) return;
    const t = touched.get(path) ?? { kinds: new Set<string>(), missing: false };
    t.kinds.add(kind);
    if (missing) t.missing = true;
    touched.set(path, t);
  };
  const frozen = (obj: object, key: PropertyKey) => {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d !== undefined && !d.configurable && "value" in d && !d.writable;
  };
  const wrapData = (obj: any, path: string) =>
    new Proxy(obj, {
      get(t, k, r) {
        if (typeof k === "string") note(`${path}.${k}`, "get", !(k in t));
        return Reflect.get(t, k, r);
      },
      has(t, k) {
        if (typeof k === "string") note(`${path}.${k}`, "has", !(k in t));
        return Reflect.has(t, k);
      },
    });
  const wrapped = new Map<string, unknown>();
  const proxy = new Proxy(real, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (typeof k !== "string") return v;
      note(k, "get", !(k in t));
      if (!["build", "version", "errors"].includes(k) || v === null || typeof v !== "object" || frozen(t, k)) return v;
      if (!wrapped.has(k)) wrapped.set(k, wrapData(v, k));
      return wrapped.get(k);
    },
    has(t, k) {
      if (typeof k === "string") note(k, "has", !(k in t));
      return Reflect.has(t, k);
    },
  });
  Object.defineProperty(globalThis, "Deno", { value: proxy, writable: false, enumerable: true, configurable: true });
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    recording = false;
    const report = Object.fromEntries(
      [...touched].sort().map(([k, v]) => [k, { kinds: [...v.kinds].sort(), missing: v.missing }]),
    );
    emit("SWEEP-TOUCHED", report);
  };
  // buno's Deno.exit() ends through the native reallyExit and skips
  // node:process "exit" listeners, as Deno 2.9.8 does (measured: a script with
  // both hooks prints only its unload line on Deno.exit(0), under buno and
  // under deno). It still dispatches "unload", which also fires on
  // process.exit() and at a natural exit. So "unload" reaches the `exits`
  // probes, which call Deno.exit inside their smoke, and the liveness probes,
  // which end on their own; "exit" stays as a fallback, and the guard keeps
  // it to one line.
  globalThis.addEventListener("unload", flush);
  process.on("exit", flush);
  return {
    stop: () => {
      recording = false;
    },
    flush,
  };
}
