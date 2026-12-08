/**
 * Deno namespace surface audit: the dump, the comparison and the table of
 * expected differences. scripts/audit-surface.ts is the command-line wrapper;
 * scripts/generate-readme.ts uses the same result for the README's
 * compatibility matrix, so the matrix cannot disagree with the audit.
 *
 * The namespace is dumped on Deno 2.9.8 (with every `--unstable-*` flag that
 * adds members, giving 136 names; the same 136 on Linux x64, macOS arm64 and
 * Windows x64) and on Bun with `./src/polyfill.ts` preloaded, then compared:
 *   - `Object.getOwnPropertyNames(Deno)` and the order of shared names;
 *   - each member's descriptor (data or accessor, writable, enumerable,
 *     configurable, getter/setter presence);
 *   - each member's type, function `length`, own static keys, and for
 *     classes the prototype's own keys (symbols included);
 *   - the own keys of namespace objects (`env`, `errors`, `build`, …) and
 *     the prototype keys of instances (`stdin`, `stdout`, `permissions`, …).
 *
 * Every difference must be listed in EXPECTED with a reason that names the
 * phase that closes it (or says it never will); anything else is
 * `unexpected`, and an EXPECTED entry that no longer matches is `stale`.
 */

/** Every `--unstable-*` flag that adds `Deno` members on 2.9.8. */
export const UNSTABLE_FLAGS = [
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
export const DUMP = String.raw`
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

export interface Member {
  descriptor: Record<string, unknown> | null;
  type?: string;
  length?: number;
  statics?: string[];
  prototype?: string[];
  keys?: string[];
  instanceOf?: string[];
  error?: string;
}

export interface Dump {
  names: string[];
  symbols: string[];
  members: Record<string, Member>;
}

export function dump(cmd: string[], cwd: string): Dump {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
  if (p.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${p.exitCode}):\n${p.stderr.toString()}`);
  }
  return JSON.parse(p.stdout.toString()) as Dump;
}

// ---------------------------------------------------------------------------
// Expected differences, with the reason for each.

/**
 * Phase 4 (unstable and legacy APIs) is deferred: these members are not
 * implemented yet. The type declarations (`buno/types`) still describe them,
 * as types only.
 */
export const PHASE4 = "Phase 4: not implemented yet (unstable and legacy APIs)";
export const INTERNAL = "never: Deno runtime internals, not public API";

/**
 * Keys are `missing:<member>` (absent from buno), `extra:<member>`,
 * `<member>.<aspect>:<key>` for a nested key missing from buno (aspect is
 * `prototype`, `statics`, `keys`, or `instanceOf`), or `<member>.<field>`
 * for a scalar mismatch (`descriptor`, `type`, `length`). A key ending in
 * `*` matches by prefix.
 */
export const EXPECTED: Record<string, string> = {
  // Phase 4 (deferred): unstable and legacy APIs.
  "missing:run": PHASE4,
  "missing:Process": PHASE4,
  "missing:serveHttp": PHASE4,
  "missing:resolveDns": PHASE4,
  "missing:telemetry": PHASE4,
  "missing:jupyter": PHASE4,
  "missing:openKv": PHASE4,
  "missing:AtomicOperation": PHASE4,
  "missing:Kv": PHASE4,
  "missing:KvU64": PHASE4,
  "missing:KvListIterator": PHASE4,
  "missing:cron": PHASE4,
  "missing:bundle": PHASE4,
  "missing:listenDatagram": PHASE4,
  "missing:UnsafeWindowSurface": PHASE4,
  "missing:connectQuic": PHASE4,
  "missing:QuicEndpoint": PHASE4,
  "missing:upgradeWebTransport": PHASE4,
  "missing:webgpu": PHASE4,
  "missing:Quic*": PHASE4,
  // Deno internals.
  "[Deno.internal].keys:*": INTERNAL,
  "stdin.instanceOf:[REF]": INTERNAL,
  "stdin.instanceOf:[UNREF]": INTERNAL,
  // Deno keys PermissionStatus's inspection on a private symbol; buno uses
  // the public Symbol.for("Deno.customInspect") so both formatters see it.
  "PermissionStatus.prototype:[Deno.privateCustomInspect]": INTERNAL,
  "PermissionStatus.prototype:[Deno.customInspect]:extra": INTERNAL,
};

const matches = (pattern: string, key: string) =>
  pattern.endsWith("*") ? key.startsWith(pattern.slice(0, -1)) : key === pattern;

export function expectedFor(key: string, expected: Record<string, string> = EXPECTED): string | undefined {
  if (key in expected) return expected[key];
  for (const [pattern, reason] of Object.entries(expected)) {
    if (pattern.endsWith("*") && matches(pattern, key)) return reason;
  }
  return undefined;
}

// ---------------------------------------------------------------------------

export interface Finding {
  key: string;
  detail: string;
  /** The EXPECTED reason; absent for an unexpected difference. */
  reason?: string;
}

export function compare(deno: Dump, buno: Dump): Finding[] {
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

export interface AuditResult {
  deno: Dump;
  buno: Dump;
  /** Every difference; expected ones carry their EXPECTED reason. */
  findings: Finding[];
  unexpected: Finding[];
  /** EXPECTED patterns that no longer match any difference. */
  stale: string[];
  /** Expected finding keys grouped by reason, in first-seen order. */
  byReason: Map<string, string[]>;
  /** How many of Deno's names buno has. */
  present: number;
}

/** Pure: judges two dumps against an EXPECTED table. */
export function evaluate(deno: Dump, buno: Dump, expected: Record<string, string> = EXPECTED): AuditResult {
  const findings = compare(deno, buno).map((f) => {
    const reason = expectedFor(f.key, expected);
    return reason === undefined ? f : { ...f, reason };
  });
  const unexpected = findings.filter((f) => f.reason === undefined);
  const hitKeys = findings.filter((f) => f.reason !== undefined).map((f) => f.key);
  // An EXPECTED entry is stale when nothing matches it any more. An expected
  // `missing:X` only applies if Deno has X on this platform.
  const stale = Object.keys(expected).filter((pattern) => {
    if (hitKeys.some((k) => matches(pattern, k))) return false;
    if (pattern.startsWith("missing:") && !pattern.endsWith("*")) {
      const name = pattern.slice(8);
      return deno.names.includes(name) || deno.symbols.includes(name);
    }
    return true;
  });
  const byReason = new Map<string, string[]>();
  for (const f of findings) {
    if (f.reason === undefined) continue;
    const list = byReason.get(f.reason) ?? [];
    list.push(f.key);
    byReason.set(f.reason, list);
  }
  const present = deno.names.filter((k) => buno.names.includes(k)).length;
  return { deno, buno, findings, unexpected, stale, byReason, present };
}

/** Dumps both runtimes from `repo` and evaluates the result. */
export function runAudit(repo: string, denoBin = "deno"): AuditResult {
  const deno = dump([denoBin, "eval", ...UNSTABLE_FLAGS, DUMP], repo);
  const buno = dump([process.execPath, "--preload", "./src/polyfill.ts", "-e", DUMP], repo);
  return evaluate(deno, buno);
}
