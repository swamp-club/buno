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
 * Every difference must be listed in EXPECTED below with the phase that
 * closes it; anything else fails the audit, and so does an EXPECTED entry
 * that no longer matches (so the list cannot go stale).
 *
 * Usage: bun scripts/audit-surface.ts [--json <file>] [--deno <bin>] [--verbose]
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const denoBin = option("--deno") ?? "deno";
const jsonOut = option("--json");
const verbose = argv.includes("--verbose");

const UNSTABLE_FLAGS = [
  "--unstable-kv",
  "--unstable-cron",
  "--unstable-net",
  "--unstable-webgpu",
  "--unstable-ffi",
  "--unstable-fs",
  "--unstable-http",
  "--unstable-broadcast-channel",
  "--unstable-worker-options",
  "--unstable-temporal",
  "--unstable-unsafe-proto",
  "--unstable-otel",
  "--unstable-bundle",
];

/** Runs in both runtimes; prints one JSON document. Plain JS, no imports. */
const DUMP = String.raw`
const keyName = (k) => typeof k === "symbol" ? "[" + (k.description ?? "") + "]" : k;
const ownKeys = (o) => Reflect.ownKeys(o).map(keyName);
const IGNORED_STATIC = new Set(["length", "name", "prototype", "arguments", "caller"]);
function descriptor(o, k) {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (!d) return null;
  return "value" in d
    ? { kind: "data", writable: d.writable, enumerable: d.enumerable, configurable: d.configurable }
    : { kind: "accessor", get: typeof d.get === "function", set: typeof d.set === "function",
        enumerable: d.enumerable, configurable: d.configurable };
}
function shape(v) {
  const out = { type: v === null ? "null" : typeof v };
  if (typeof v === "function") {
    out.length = v.length;
    out.statics = ownKeys(v).filter((k) => !IGNORED_STATIC.has(k));
    const proto = v.prototype;
    if (proto && typeof proto === "object") {
      const keys = ownKeys(proto).filter((k) => k !== "constructor");
      if (keys.length > 0 || /^[A-Z]/.test(v.name)) out.prototype = keys;
    }
  } else if (v && typeof v === "object") {
    out.keys = ownKeys(v);
    const proto = Object.getPrototypeOf(v);
    if (proto && proto !== Object.prototype && proto !== null) {
      out.instanceOf = ownKeys(proto).filter((k) => k !== "constructor");
    }
  }
  return out;
}
const result = { names: Object.getOwnPropertyNames(Deno), symbols: Object.getOwnPropertySymbols(Deno).map(keyName), members: {} };
for (const k of Reflect.ownKeys(Deno)) {
  const name = keyName(k);
  let value, error;
  try { value = Deno[k]; } catch (e) { error = String(e); }
  result.members[name] = { descriptor: descriptor(Deno, k), ...(error ? { error } : shape(value)) };
}
console.log(JSON.stringify(result));
`;

interface Member {
  descriptor: Record<string, unknown> | null;
  type?: string;
  length?: number;
  statics?: string[];
  prototype?: string[];
  keys?: string[];
  instanceOf?: string[];
  error?: string;
}

interface Dump {
  names: string[];
  symbols: string[];
  members: Record<string, Member>;
}

function dump(cmd: string[], cwd: string): Dump {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  if (p.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${p.exitCode}):\n${p.stderr.toString()}`);
  }
  return JSON.parse(p.stdout.toString()) as Dump;
}

// ---------------------------------------------------------------------------
// Expected differences, with the reason for each.

const NOT_YET = "not implemented yet (FFI, full Deno.test adapter)";
const OUT_OF_SCOPE = "out of scope (unstable and legacy APIs)";
const INTERNAL = "never: Deno runtime internals, not public API";

/**
 * Keys are `missing:<member>` (absent from buno), `extra:<member>`,
 * `<member>.<aspect>:<key>` for a nested key missing from buno (aspect is
 * `prototype`, `statics`, `keys`, or `instanceOf`), or `<member>.<field>`
 * for a scalar mismatch (`descriptor`, `type`, `length`). A key ending in
 * `*` matches by prefix.
 */
const EXPECTED: Record<string, string> = {
  // Not implemented yet: FFI.
  "missing:dlopen": NOT_YET,
  "missing:UnsafeCallback": NOT_YET,
  "missing:UnsafePointer": NOT_YET,
  "missing:UnsafePointerView": NOT_YET,
  "missing:UnsafeFnPointer": NOT_YET,
  // Out of scope: unstable and legacy APIs.
  "missing:run": OUT_OF_SCOPE,
  "missing:Process": OUT_OF_SCOPE,
  "missing:serveHttp": OUT_OF_SCOPE,
  "missing:resolveDns": OUT_OF_SCOPE,
  "missing:telemetry": OUT_OF_SCOPE,
  "missing:jupyter": OUT_OF_SCOPE,
  "missing:openKv": OUT_OF_SCOPE,
  "missing:AtomicOperation": OUT_OF_SCOPE,
  "missing:Kv": OUT_OF_SCOPE,
  "missing:KvU64": OUT_OF_SCOPE,
  "missing:KvListIterator": OUT_OF_SCOPE,
  "missing:cron": OUT_OF_SCOPE,
  "missing:bundle": OUT_OF_SCOPE,
  "missing:listenDatagram": OUT_OF_SCOPE,
  "missing:UnsafeWindowSurface": OUT_OF_SCOPE,
  "missing:connectQuic": OUT_OF_SCOPE,
  "missing:QuicEndpoint": OUT_OF_SCOPE,
  "missing:upgradeWebTransport": OUT_OF_SCOPE,
  "missing:webgpu": OUT_OF_SCOPE,
  "missing:Quic*": OUT_OF_SCOPE,
  // Not implemented yet: the full Deno.test surface (hooks, each, sanitizer options).
  "test.length": NOT_YET,
  "test.statics:*": NOT_YET,
  // Deno internals.
  "[Deno.internal].keys:*": INTERNAL,
  "stdin.instanceOf:[REF]": INTERNAL,
  "stdin.instanceOf:[UNREF]": INTERNAL,
  // Deno keys PermissionStatus's inspection on a private symbol; buno uses
  // the public Symbol.for("Deno.customInspect") so both formatters see it.
  "PermissionStatus.prototype:[Deno.privateCustomInspect]": INTERNAL,
  "PermissionStatus.prototype:[Deno.customInspect]:extra": INTERNAL,
};

function expectedFor(key: string): string | undefined {
  if (key in EXPECTED) return EXPECTED[key];
  for (const [pattern, phase] of Object.entries(EXPECTED)) {
    if (pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1))) return phase;
  }
  return undefined;
}

// ---------------------------------------------------------------------------

interface Finding {
  key: string;
  detail: string;
}

function compare(deno: Dump, buno: Dump): Finding[] {
  const findings: Finding[] = [];
  const add = (key: string, detail: string) => findings.push({ key, detail });

  const denoAll = [...deno.names, ...deno.symbols];
  const bunoAll = [...buno.names, ...buno.symbols];
  for (const k of denoAll) if (!bunoAll.includes(k)) add(`missing:${k}`, "absent from buno");
  for (const k of bunoAll) if (!denoAll.includes(k)) add(`extra:${k}`, "not in Deno 2.9.8");

  const sharedDeno = deno.names.filter((k) => buno.names.includes(k));
  const sharedBuno = buno.names.filter((k) => deno.names.includes(k));
  if (sharedDeno.join() !== sharedBuno.join()) {
    const i = sharedDeno.findIndex((k, n) => sharedBuno[n] !== k);
    add("order", `shared names diverge at index ${i}: Deno ${sharedDeno[i]}, buno ${sharedBuno[i]}`);
  }

  for (const name of denoAll) {
    const d = deno.members[name];
    const b = buno.members[name];
    if (!d || !b) continue;
    if (JSON.stringify(d.descriptor) !== JSON.stringify(b.descriptor)) {
      add(`${name}.descriptor`, `Deno ${JSON.stringify(d.descriptor)}, buno ${JSON.stringify(b.descriptor)}`);
    }
    if (b.error) {
      add(`${name}.error`, `reading it throws on buno: ${b.error}`);
      continue;
    }
    if (d.type !== b.type) add(`${name}.type`, `Deno ${d.type}, buno ${b.type}`);
    if (d.type === "function" && b.type === "function" && d.length !== b.length) {
      add(`${name}.length`, `Deno ${d.length}, buno ${b.length}`);
    }
    for (const aspect of ["statics", "prototype", "keys", "instanceOf"] as const) {
      const dk = d[aspect];
      const bk = b[aspect];
      if (!dk) continue;
      for (const k of dk) if (!bk?.includes(k)) add(`${name}.${aspect}:${k}`, "absent from buno");
      for (const k of bk ?? []) if (!dk.includes(k)) add(`${name}.${aspect}:${k}:extra`, "not in Deno 2.9.8");
    }
  }
  return findings;
}

const deno = dump([denoBin, "eval", ...UNSTABLE_FLAGS, DUMP], repo);
const buno = dump([process.execPath, "--preload", "./src/polyfill.ts", "-e", DUMP], repo);
const findings = compare(deno, buno);

const unexpected = findings.filter((f) => expectedFor(f.key) === undefined);
const hitKeys = findings.map((f) => f.key).filter((k) => expectedFor(k) !== undefined);
// An EXPECTED entry is stale when nothing matches it any more. An expected
// `missing:X` only applies if Deno has X on this platform.
const stale = Object.keys(EXPECTED).filter((pattern) => {
  const matches = (k: string) => pattern.endsWith("*") ? k.startsWith(pattern.slice(0, -1)) : k === pattern;
  if (hitKeys.some(matches)) return false;
  if (pattern.startsWith("missing:") && !pattern.endsWith("*")) {
    const name = pattern.slice(8);
    return deno.names.includes(name) || deno.symbols.includes(name);
  }
  return true;
});

const byPhase = new Map<string, string[]>();
for (const k of hitKeys) {
  const phase = expectedFor(k)!;
  const list = byPhase.get(phase) ?? [];
  list.push(k);
  byPhase.set(phase, list);
}

const present = deno.names.filter((k) => buno.names.includes(k)).length;
console.log(
  `audit-surface: Deno 2.9.8 has ${deno.names.length} names (+${deno.symbols.length} symbols); ` +
    `buno has ${present} of them, ${buno.names.length - present} extra`,
);
for (const [phase, keys] of byPhase) {
  console.log(`  expected, ${phase}: ${keys.length}${verbose ? `\n    ${keys.join("\n    ")}` : ""}`);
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
