/**
 * The pure half of the method sweep (scripts/run-method-diff.ts): inputs
 * generated from a method's schema, one method run's outcome normalized so
 * runs under different runtimes compare, and the comparison. Runtime-neutral
 * (no Bun or Deno APIs): scripts/method-child.ts uses it under both.
 */

// ---------------------------------------------------------------------------
// Inputs from a JSON Schema (zod's toJSONSchema, io: "input")

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema | JsonSchema[];
  prefixItems?: JsonSchema[];
  minItems?: number;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  examples?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  additionalProperties?: boolean | JsonSchema;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  definitions?: Record<string, JsonSchema>;
  [k: string]: unknown;
};

const FORMAT_SAMPLES: Record<string, string> = {
  email: "user@example.com",
  uri: "https://example.com/",
  url: "https://example.com/",
  "uri-reference": "https://example.com/",
  uuid: "00000000-0000-4000-8000-000000000000",
  guid: "00000000-0000-4000-8000-000000000000",
  "date-time": "2026-01-01T00:00:00Z",
  datetime: "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  time: "00:00:00",
  duration: "PT1M",
  ipv4: "192.0.2.1",
  ipv6: "2001:db8::1",
  hostname: "example.com",
  cidrv4: "192.0.2.0/24",
  cidrv6: "2001:db8::/32",
  base64: "dGVzdA==",
  base64url: "dGVzdA",
  jwt: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.",
  cuid: "cjld2cjxh0000qzrmn831i7rn",
  cuid2: "tz4a98xxat96iws9zmbrgj3a",
  ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  nanoid: "V1StGXR8_Z5jdHi6B-myT",
  emoji: "🙂",
  e164: "+15555550100",
};

/** Candidates tried against a `pattern`, in order. */
const PATTERN_SAMPLES = [
  "test", "example", "test-1", "a", "A", "1", "a1", "Test1", "test_1", "us-east-1", "x", "abc123",
  "example.com", "https://example.com/", "/tmp/test", "v1.0.0", "1.0.0", "2026-01-01", "test@example.com",
  "00000000-0000-4000-8000-000000000000", "arn:aws:iam::123456789012:role/test", "i-0123456789abcdef0",
  "sg-0123456789abcdef0", "vpc-0123456789abcdef0", "subnet-0123456789abcdef0", "ami-0123456789abcdef0",
  "projects/test/locations/global", "@scope/name", "owner/repo", "main", "ABC", "TEST", "0", "test.txt",
];

function fitLength(s: string, schema: JsonSchema): string {
  let out = s;
  if (schema.minLength !== undefined && out.length < schema.minLength) out = out.padEnd(schema.minLength, "x");
  if (schema.maxLength !== undefined && out.length > schema.maxLength) out = out.slice(0, schema.maxLength);
  return out;
}

function sampleString(schema: JsonSchema): string {
  if (schema.format && FORMAT_SAMPLES[schema.format]) return FORMAT_SAMPLES[schema.format]!;
  if (schema.pattern) {
    let re: RegExp | undefined;
    try {
      re = new RegExp(schema.pattern, "u");
    } catch {
      try {
        re = new RegExp(schema.pattern);
      } catch {
        re = undefined;
      }
    }
    if (re) {
      for (const c of PATTERN_SAMPLES) {
        const fitted = fitLength(c, schema);
        if (re.test(fitted)) return fitted;
      }
    }
  }
  return fitLength("test", schema);
}

function sampleNumber(schema: JsonSchema, integer: boolean): number {
  let n = schema.minimum ?? (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 1);
  if (schema.maximum !== undefined && n > schema.maximum) n = schema.maximum;
  if (schema.exclusiveMaximum !== undefined && n >= schema.exclusiveMaximum) n = schema.exclusiveMaximum - 1;
  if (schema.multipleOf) n = Math.ceil(n / schema.multipleOf) * schema.multipleOf;
  return integer ? Math.ceil(n) : n;
}

function resolveRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (ref === "#") return root;
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  if (!m) return undefined;
  return (root[m[1]!] as Record<string, JsonSchema> | undefined)?.[decodeURIComponent(m[2]!)];
}

/**
 * A value for `schema`: its default, first example, const or first enum
 * value when it has one, else the simplest value of its type (only required
 * object properties, the fewest array items allowed, a string that fits its
 * format, pattern and length). Deterministic: the same schema always gives the
 * same value.
 */
export function sampleFromSchema(schema: JsonSchema | boolean | undefined, root?: JsonSchema, depth = 0): unknown {
  if (schema === undefined || schema === true || schema === false) return "test";
  const top = root ?? schema;
  if (depth > 12) return null;
  if (schema.$ref) {
    const target = resolveRef(schema.$ref, top);
    return target ? sampleFromSchema(target, top, depth + 1) : null;
  }
  if (schema.default !== undefined) return structuredClone(schema.default);
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return structuredClone(schema.examples[0]);
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const options = schema.anyOf ?? schema.oneOf;
  if (options && options.length > 0) {
    const pick = options.find((o) => o.type !== "null") ?? options[0]!;
    return sampleFromSchema(pick, top, depth + 1);
  }
  if (schema.allOf && schema.allOf.length > 0) {
    const parts = schema.allOf.map((s) => sampleFromSchema(s, top, depth + 1));
    if (parts.every((p) => typeof p === "object" && p !== null && !Array.isArray(p))) return Object.assign({}, ...parts);
    return parts[0];
  }
  const type = Array.isArray(schema.type) ? (schema.type.find((t) => t !== "null") ?? schema.type[0]) : schema.type;
  switch (type ?? (schema.properties ? "object" : undefined)) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) out[key] = sampleFromSchema(schema.properties?.[key], top, depth + 1);
      return out;
    }
    case "array": {
      if (schema.prefixItems) return schema.prefixItems.map((s) => sampleFromSchema(s, top, depth + 1));
      const n = schema.minItems ?? 0;
      const item = Array.isArray(schema.items) ? schema.items[0] : schema.items;
      return Array.from({ length: n }, () => sampleFromSchema(item, top, depth + 1));
    }
    case "string":
      return sampleString(schema);
    case "integer":
      return sampleNumber(schema, true);
    case "number":
      return sampleNumber(schema, false);
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return "test";
  }
}

/**
 * A seeded `Math.random` replacement (mulberry32), the same sequence under
 * every runtime: a method that picks random values picks the same ones in
 * each run. The seed comes from `key` (the type and method).
 */
export function seededRandom(key: string): () => number {
  let a = 0x811c9dc5;
  for (const ch of key) a = Math.imul(a ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Normalized outcomes

/** What one method run produced, as compared across runtimes. */
export interface MethodOutcome {
  type: string;
  method: string;
  /**
   * `ok`, the harness stage that failed, `timeout` (the method outlived its
   * budget), `killed` (the child died during it) or `not-loaded` (its bundle
   * did not load in this run, so it could not be called).
   */
  outcome: "ok" | "global-arguments" | "inputs" | "execute" | "timeout" | "killed" | "not-loaded";
  error?: { name: string; message: string; kind: string };
  resources: { specName: string; name: string; data: unknown }[];
  files: { specName: string; name: string; size: number; contentType: string; content?: string }[];
  returnValue: unknown;
  logCount: number;
  durationMs: number;
}

/**
 * The kind of an error, the same under every runtime for the same cause:
 * failures to reach the network (the sweep runs offline) read differently in
 * Deno, Bun and Node, so they all count as `network`. Otherwise the error's
 * name (`NotFound`, `TypeError`, `ZodError`, ...).
 */
export function errorKind(name: string, message: string): string {
  if (
    /error sending request|dns error|failed to lookup address|Unable to connect|ConnectionRefused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|fetch failed|Network is unreachable|network unreachable|connection refused|Temporary failure in name resolution|Could not resolve host|os error 101|os error 111|tcp connect error|client error \(Connect\)|FailedToOpenSocket|ConnectionClosed|No address associated/i
      .test(`${name}: ${message}`)
  ) return "network";
  if (/AbortError|TimeoutError/.test(name)) return name;
  return name || "Error";
}

/**
 * The same JavaScript error in V8's words (Deno) and JavaScriptCore's (Bun),
 * as one canonical message: the engines word TypeErrors and ReferenceErrors
 * differently, which buno cannot change and the comparison should not count.
 */
const ENGINE_MESSAGES: [RegExp, string][] = [
  // JSC: "f is not a function. (In 'f(x)', 'f' is undefined)"
  [/^(.*? is not a (?:function|constructor))\. \(In '.*', '.*' is (?:undefined|null|an instance of \w+)\)$/s, "$1"],
  // JSC: "x is not a constructor (evaluating 'new x()')"
  [/^(.*? is not a (?:function|constructor)) \(evaluating '.*'\)$/s, "$1"],
  // JSC "undefined is not an object (evaluating 'a.b')"; V8 "Cannot read properties of undefined (reading 'b')"
  [/^(undefined|null) is not an object \(evaluating '.*'\)$/s, "cannot read a property of $1"],
  [/^Cannot read properties of (undefined|null) \(reading '.*'\)$/s, "cannot read a property of $1"],
  [/^Cannot set properties of (undefined|null) \(setting '.*'\)$/s, "cannot read a property of $1"],
  // JSC "Can't find variable: x"; V8 "x is not defined"
  [/^Can't find variable: (\S+)$/, "$1 is not defined"],
  // JSON.parse
  [/^JSON Parse error: .*/s, "invalid JSON"],
  [/^(?:Unexpected token .*(?:is not valid JSON|in JSON at position \d+)|Unexpected end of JSON input|Unexpected non-whitespace character after JSON.*|Expected .* in JSON at position \d+.*)$/s, "invalid JSON"],
  // V8 "Assignment to constant variable."; JSC "Attempted to assign to readonly property."
  [/^(?:Assignment to constant variable\.|Attempted to assign to readonly property\.)$/, "assignment to a constant"],
];

export function canonicalEngineMessage(message: string): string {
  for (const [re, to] of ENGINE_MESSAGES) if (re.test(message)) return message.replace(re, to);
  return message;
}

/** A message with volatile parts masked (quoted names, paths, numbers, hex ids), so equal failures compare equal. */
export function maskMessage(message: string): string {
  return canonicalEngineMessage((message.split("\n").find((l) => l.trim()) ?? "").trim())
    .replace(/"[^"]*"/g, '"…"')
    .replace(/'[^']*'/g, "'…'")
    .replace(/`[^`]*`/g, "`…`")
    .replace(/(?:file:\/\/)?(?:\/[\w.@+~-]+)+/g, "<path>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+/g, "N")
    .slice(0, 300);
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
/** Keys whose values are timings or timestamps: `durationMs`, `createdAt`, `started_at`, `elapsed`, `pid`, ... */
const VOLATILE_KEY = new RegExp(
  [
    "^(?:time|timestamp|date|now|pid|uptime|elapsed|duration|took|latency|created|updated|modified|mtime|atime|ctime|birthtime)$",
    "^(?:duration|elapsed|latency)[A-Z_]",
    "[a-z](?:At|Time|Timestamp|Ms|Millis|Seconds|Date|Duration|Elapsed)$",
    "_(?:at|time|timestamp|ms|millis|seconds|date|duration|elapsed)$",
  ].join("|"),
);

/**
 * `value` with what legitimately differs between two runs masked: uuids,
 * ISO timestamps, long hex ids, epoch-like numbers, and the values of keys
 * named like timings or timestamps.
 */
export function maskVolatile(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[deep]";
  if (typeof value === "string") {
    return value.replace(UUID_RE, "<uuid>").replace(ISO_RE, "<time>").replace(/\b[0-9a-f]{16,}\b/gi, "<hex>");
  }
  if (typeof value === "number") return value > 1e12 && value < 1e14 ? "<epoch>" : value;
  if (Array.isArray(value)) return value.map((v) => maskVolatile(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[k];
      out[k] = VOLATILE_KEY.test(k) && (typeof v === "number" || typeof v === "string") ? "<volatile>" : maskVolatile(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Replaces each `from` string with its token everywhere in `value` (strings and keys), longest first. */
export function replacePaths<T>(value: T, replacements: Record<string, string>): T {
  const pairs = Object.entries(replacements).filter(([from]) => from.length > 1).sort((a, b) => b[0].length - a[0].length);
  if (pairs.length === 0) return value;
  const fix = (s: string) => pairs.reduce((acc, [from, to]) => acc.split(from).join(to), s);
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 64) return v;
    if (typeof v === "string") return fix(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[fix(k)] = walk(x, depth + 1);
      return out;
    }
    return v;
  };
  return walk(value, 0) as T;
}

/** Keeps JSON values small: a string over `max` characters is cut, a value whose JSON is over `maxJson` becomes its size and start. */
export function clip(value: unknown, max = 2000, maxJson = 20_000): unknown {
  let json: string;
  try {
    json = JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
  if (json.length > maxJson) return { clipped: true, jsonLength: json.length, start: json.slice(0, max) };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.length > max ? `${v.slice(0, max)}… (${v.length - max} more chars)` : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(JSON.parse(json));
}

// ---------------------------------------------------------------------------
// Comparison

export type Level = "same" | "soft" | "hard";

export interface Difference {
  level: Level;
  /** What differs: outcome, error-kind, error-message, resources, resource-data, files, file-content, return-shape, return-value. */
  fields: string[];
}

/** The shape of a value: types and keys, no values. */
export function shapeOf(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length === 0 ? [] : [shapeOf(value[0], depth + 1)];
  if (typeof value === "object") {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, shapeOf((value as Record<string, unknown>)[k], depth + 1)]));
  }
  return typeof value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * How two outcomes of one method differ. `soft` `timing` when one timed out
 * and the other took at least half as long. Otherwise `hard`: the outcome, the error kind,
 * which resources or files were written, or the return value's shape. `soft`:
 * only the error message, the data written, or the return value's contents
 * (volatile parts masked).
 */
export function compareOutcomes(a: MethodOutcome, b: MethodOutcome): Difference {
  // One run hit its timeout and the other failed or finished late (retries,
  // backoff): timing, not behavior.
  const [slow, other] = a.outcome === "timeout" ? [a, b] : [b, a];
  if (slow.outcome === "timeout" && other.outcome !== "timeout" && other.durationMs >= slow.durationMs / 2) {
    return { level: "soft", fields: ["timing"] };
  }
  const hard: string[] = [];
  const soft: string[] = [];
  if (a.outcome !== b.outcome) hard.push("outcome");
  if (a.error && b.error) {
    if (a.error.kind !== b.error.kind) hard.push("error-kind");
    else if (a.error.kind !== "network" && maskMessage(a.error.message) !== maskMessage(b.error.message)) soft.push("error-message");
  }
  const names = (o: MethodOutcome) => o.resources.map((r) => `${r.specName}/${r.name}`).sort();
  if (!same(names(a), names(b))) hard.push("resources");
  else if (!same(a.resources.map((r) => maskVolatile(r.data)), b.resources.map((r) => maskVolatile(r.data)))) soft.push("resource-data");
  const fileNames = (o: MethodOutcome) => o.files.map((f) => `${f.specName}/${f.name}`).sort();
  if (!same(fileNames(a), fileNames(b))) hard.push("files");
  else if (!same(a.files.map((f) => maskVolatile(f.content ?? f.size)), b.files.map((f) => maskVolatile(f.content ?? f.size)))) {
    soft.push("file-content");
  }
  if (a.outcome === "ok" && b.outcome === "ok") {
    if (!same(shapeOf(a.returnValue), shapeOf(b.returnValue))) hard.push("return-shape");
    else if (!same(maskVolatile(a.returnValue), maskVolatile(b.returnValue))) soft.push("return-value");
  }
  return { level: hard.length > 0 ? "hard" : soft.length > 0 ? "soft" : "same", fields: [...hard, ...soft] };
}

/**
 * Where a difference comes from, given the three runs of one method:
 * Swamp's own (deno bundle) bundle under Deno (the reference), the same
 * bundle under Bun with buno, and buno's Bun.build bundle under Bun with buno.
 *   same        all three agree
 *   runtime     Deno and buno differ on the same bundle
 *   bundling    they agree on Swamp's bundle, buno's own bundle differs
 *   differs     Deno and buno's bundle differ, and Swamp's bundle did not run on buno to tell which
 *   no-reference  the reference did not run (Swamp's bundle missing, or it failed to load under Deno)
 * (run-method-diff.ts adds `nondeterministic`: the runs differ, but so does
 * a second Deno run of the method.)
 */
export type Attribution = "same" | "runtime" | "bundling" | "differs" | "no-reference" | "nondeterministic";

export interface Verdict {
  attribution: Attribution;
  level: Level;
  fields: string[];
}

export function judge(deno?: MethodOutcome, bunPrebuilt?: MethodOutcome, bunBuilt?: MethodOutcome): Verdict {
  if (!deno) return { attribution: "no-reference", level: "same", fields: [] };
  if (bunPrebuilt) {
    const rt = compareOutcomes(deno, bunPrebuilt);
    if (rt.level !== "same") return { attribution: "runtime", ...rt };
    if (bunBuilt) {
      const bd = compareOutcomes(bunPrebuilt, bunBuilt);
      if (bd.level !== "same") return { attribution: "bundling", ...bd };
    }
    return { attribution: "same", level: "same", fields: [] };
  }
  if (!bunBuilt) return { attribution: "no-reference", level: "same", fields: [] };
  const d = compareOutcomes(deno, bunBuilt);
  return d.level === "same" ? { attribution: "same", level: "same", fields: [] } : { attribution: "differs", ...d };
}
