/**
 * `Deno.dlopen`, `Deno.UnsafePointer`, `Deno.UnsafePointerView`,
 * `Deno.UnsafeFnPointer` and `Deno.UnsafeCallback` over `bun:ffi`.
 *
 * Behavior follows Deno 2.9.8 (ext/ffi/00_ffi.js and the Rust ops behind
 * it), measured on Deno where the source leaves room:
 * - Pointers are opaque: frozen, null-prototype objects with no keys (Deno
 *   uses V8 `External`s), a fresh object per value, `null` for address 0.
 *   `bun:ffi` pointers are numbers; they are wrapped and unwrapped at every
 *   boundary. Addresses are kept as `bigint`, so values past 2^53 survive.
 * - Arguments are validated as Deno's slow path does, with its messages:
 *   `i32` takes only int32 numbers (not `-0`, `1.5`, strings or bigints),
 *   `u8`/`u16` take uint32 numbers and truncate, 64-bit types take a bigint
 *   (wrapped) or a number (truncated, saturated to i64), `bool` takes only
 *   booleans, `pointer`/`function` take `null` or a pointer object, `buffer`
 *   takes `null`, an `ArrayBuffer` (not a `SharedArrayBuffer`) or any view.
 *   `u64`/`i64`/`usize`/`isize` results are always `bigint`.
 * - Symbol definitions are validated before the library opens, with serde's
 *   messages (`missing field \`parameters\``, `unknown variant ...`).
 *   `name` aliases, `optional`, statics (`{ type }`) and `nonblocking` are
 *   supported. Sync symbols are plain data properties; statics and
 *   nonblocking symbols are non-writable and non-configurable.
 * - `nonblocking: true` runs the call on a worker thread from a small pool
 *   (spawned on demand, `unref`'d while idle), so blocking calls such as
 *   `fcntl(F_BARRIERFSYNC)` neither stall the event loop nor each other.
 *   `buffer` arguments are passed by address and kept alive until the call
 *   settles. Argument errors reject the returned promise.
 *
 * Not available in Bun: struct-by-value parameters and results (`{ struct:
 * [...] }`): definitions are accepted (an empty struct is still a
 * `TypeError`), but calling such a symbol throws `Deno.errors.NotSupported`,
 * and an `UnsafeCallback` with a struct throws it on construction.
 * Callbacks run on the JS thread; `UnsafeCallback.threadSafe` with a `void`
 * result uses Bun's thread-safe callbacks, which may be invoked from any
 * thread but run deferred even when called from the JS thread. A
 * nonblocking call given any other callback (as the function called, or as
 * a `function`/`pointer` argument) rejects with `Deno.errors.NotSupported`:
 * it runs on a worker thread, which cannot enter such a callback. Permission
 * checks (`--allow-ffi`) are not modeled. Deno 2.9.8's
 * `UnsafePointerView#getBool` returns a corrupted value; buno returns the
 * boolean.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BadResource, NotSupported, pathFromURL } from "../errors.ts";
import { BunWorker } from "../globals/worker.ts";

type BunFFI = typeof import("bun:ffi");
type BunType = "void" | "bool" | "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "u64" | "i64" | "f32" | "f64" | "ptr";
// deno-lint-ignore no-explicit-any
type AnyFn = (...args: any[]) => any;

let bunFFI: BunFFI | undefined;
function ffi(): BunFFI {
  if (bunFFI) return bunFFI;
  try {
    // A literal global `require()` so `bun build --compile` keeps it.
    bunFFI = require("bun:ffi") as BunFFI;
  } catch (err) {
    throw new NotSupported(`FFI is not available in this runtime: ${(err as Error)?.message ?? err}`);
  }
  return bunFFI;
}

// ---------------------------------------------------------------------------
// Pointers

/** An opaque pointer value (Deno's `Deno.PointerObject`). */
export type PointerObject = { readonly [brand]: never };
declare const brand: unique symbol;
export type PointerValue = PointerObject | null;

const ADDRESS = new WeakMap<object, bigint>();
/** Keeps the buffer behind `UnsafePointer.of()` alive as long as its pointer. */
const POINTER_TO_BUFFER = new WeakMap<object, unknown>();

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

function makePointer(address: bigint): PointerValue {
  const addr = BigInt.asUintN(64, address);
  if (addr === 0n) return null;
  const p = Object.freeze(Object.create(null)) as PointerObject;
  ADDRESS.set(p, addr);
  return p;
}

function isPointer(value: unknown): value is PointerObject {
  return typeof value === "object" && value !== null && ADDRESS.has(value);
}

/** A `bun:ffi` pointer (number, bigint past 2^53, or null) as a pointer object. */
function fromBunPointer(value: unknown): PointerValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return makePointer(value);
  if (typeof value === "number") return value === 0 ? null : makePointer(BigInt(value));
  return null;
}

/** An address in the form `bun:ffi` accepts for a `ptr` argument. */
function toBunPointer(address: bigint): number | bigint | null {
  if (address === 0n) return null;
  return address <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(address) : address;
}

/** An address as a number for `bun:ffi`'s `read.*` / `toArrayBuffer` / `CString`. */
function toBunAddress(address: bigint): number {
  const a = BigInt.asUintN(64, address);
  if (a > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`buno: address 0x${a.toString(16)} is beyond what bun:ffi can read`);
  }
  return Number(a);
}

/** Converts a pointer argument of an op (`*mut c_void`): null or a pointer object. */
function opPointer(value: unknown): bigint {
  if (value === null) return 0n;
  if (isPointer(value)) return ADDRESS.get(value)!;
  throw new TypeError("expected external");
}

/** V8's `IntegerValue` on a number: NaN is 0, truncation, saturation to i64. */
function integerValue(n: number): bigint {
  if (Number.isNaN(n)) return 0n;
  if (n >= 9223372036854775808) return I64_MAX;
  if (n <= -9223372036854775808) return I64_MIN;
  return BigInt(Math.trunc(n));
}

/** An op's `#[number] isize` argument (offsets). */
function opIsize(value: unknown): bigint {
  if (typeof value === "number") return integerValue(value);
  if (typeof value === "bigint") return BigInt.asIntN(64, value);
  throw new TypeError("expected f64");
}

/** An op's `#[number] usize` argument (lengths): negative values are 0. */
function opUsize(value: unknown): number {
  if (typeof value === "number") {
    if (Number.isNaN(value) || value <= 0) return 0;
    return Math.trunc(value);
  }
  if (typeof value === "bigint") return Number(BigInt.asUintN(64, value));
  throw new TypeError("expected f64");
}

// ---------------------------------------------------------------------------
// Native types and definition validation (serde's wording)

const TYPE_NAMES = [
  "void", "bool", "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64",
  "usize", "isize", "f32", "f64", "pointer", "buffer", "function", "struct",
] as const;
type ScalarType = Exclude<(typeof TYPE_NAMES)[number], "struct">;
type NativeType = ScalarType | { struct: NativeType[] };

const VARIANTS = TYPE_NAMES.map((t) => `\`${t}\``).join(", ");

/** serde's `Unexpected` phrase for a JS value. */
function unexpected(v: unknown): string {
  if (v === null || v === undefined) return "null";
  switch (typeof v) {
    case "boolean":
      return `boolean \`${v}\``;
    case "number":
      return Number.isInteger(v) ? `integer \`${v}\`` : `floating point \`${v}\``;
    case "bigint":
      return `integer \`${v}\``;
    case "string":
      return `string ${JSON.stringify(v)}`;
    case "object":
      return Array.isArray(v) ? "sequence" : "map";
    default:
      return "map";
  }
}

function parseType(v: unknown): NativeType {
  if (typeof v === "string") {
    if ((TYPE_NAMES as readonly string[]).includes(v) && v !== "struct") return v as ScalarType;
    if (v === "struct") throw new TypeError("invalid type: unit variant, expected newtype variant");
    throw new TypeError(`unknown variant \`${v}\`, expected one of ${VARIANTS}`);
  }
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const keys = Object.keys(v);
    if (keys.length !== 1) throw new TypeError("invalid value: map, expected map with a single key");
    const key = keys[0]!;
    if (key !== "struct") throw new TypeError(`unknown variant \`${key}\`, expected one of ${VARIANTS}`);
    const fields = (v as { struct: unknown }).struct;
    if (!Array.isArray(fields)) throw new TypeError(`invalid type: ${unexpected(fields)}, expected a sequence`);
    return { struct: fields.map(parseType) };
  }
  throw new TypeError(`invalid type: ${unexpected(v)}, expected string or map`);
}

interface FunctionDef {
  kind: "function";
  name: string | undefined;
  parameters: NativeType[];
  result: NativeType;
  nonblocking: boolean;
  optional: boolean;
}

interface StaticDef {
  kind: "static";
  name: string | undefined;
  type: unknown;
  optional: boolean;
}

function expectBool(v: unknown): boolean {
  if (typeof v !== "boolean") throw new TypeError(`invalid type: ${unexpected(v)}, expected a boolean`);
  return v;
}

/** Deserializes a `ForeignFunction` (fields in the object's key order, as serde_v8 reads them). */
function parseFunctionDef(def: unknown): FunctionDef {
  if (Array.isArray(def)) {
    throw new TypeError(`invalid length ${def.length}, expected struct ForeignFunction with 5 elements`);
  }
  if (typeof def !== "object" || def === null) {
    throw new TypeError(`invalid type: ${unexpected(def)}, expected struct ForeignFunction`);
  }
  const out: Partial<FunctionDef> = { kind: "function", nonblocking: false, optional: false };
  let parameters: NativeType[] | undefined;
  let result: NativeType | undefined;
  for (const key of Object.keys(def)) {
    const value = (def as Record<string, unknown>)[key];
    if (value === undefined) continue;
    switch (key) {
      case "name":
        if (value === null) break;
        if (typeof value !== "string") throw new TypeError(`invalid type: ${unexpected(value)}, expected a string`);
        out.name = value;
        break;
      case "parameters":
        if (!Array.isArray(value)) throw new TypeError(`invalid type: ${unexpected(value)}, expected a sequence`);
        parameters = value.map(parseType);
        break;
      case "result":
        result = parseType(value);
        break;
      case "nonblocking":
        if (value !== null) out.nonblocking = expectBool(value);
        break;
      case "optional":
        out.optional = expectBool(value);
        break;
    }
  }
  if (parameters === undefined) throw new TypeError("missing field `parameters`");
  if (result === undefined) throw new TypeError("missing field `result`");
  out.parameters = parameters;
  out.result = result;
  return out as FunctionDef;
}

/** A `ForeignStatic` (`{ type: string, name?: string }`), else a `ForeignFunction`. */
function parseSymbolDef(def: unknown): FunctionDef | StaticDef {
  if (typeof def === "object" && def !== null && !Array.isArray(def)) {
    const d = def as Record<string, unknown>;
    if (typeof d.type === "string" && (d.name === undefined || d.name === null || typeof d.name === "string")) {
      return {
        kind: "static",
        name: typeof d.name === "string" ? d.name : undefined,
        type: d.type,
        optional: d.optional === true,
      };
    }
  }
  return parseFunctionDef(def);
}

function hasStruct(t: NativeType): boolean {
  return typeof t === "object";
}

function usesStruct(def: { parameters: NativeType[]; result: NativeType }): boolean {
  return def.parameters.some(hasStruct) || hasStruct(def.result);
}

/** libffi refuses empty structs when the call interface is built. */
function checkStructFields(t: NativeType): void {
  if (typeof t !== "object") return;
  if (t.struct.length === 0) throw new TypeError("Struct must have at least one field");
  for (const f of t.struct) checkStructFields(f);
}

function bunType(t: NativeType): BunType {
  switch (t) {
    case "usize":
      return "u64";
    case "isize":
      return "i64";
    case "pointer":
    case "buffer":
    case "function":
      return "ptr";
    default:
      return typeof t === "object" ? "ptr" : t;
  }
}

/**
 * The native argument list: Deno accepts a `"void"` parameter (libffi gets a
 * zero-size argument), `bun:ffi` refuses it, so it is left out.
 */
function bunParams(parameters: NativeType[]): BunType[] {
  return parameters.filter((t) => t !== "void").map(bunType);
}

function structNotSupported(): NotSupported {
  return new NotSupported("FFI struct-by-value parameters and results are not supported by buno (bun:ffi has no struct ABI)");
}

// ---------------------------------------------------------------------------
// Argument and result conversion

function isInt32(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 && !Object.is(v, -0);
}

function isUint32(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 4294967295 && !Object.is(v, -0);
}

function isAnyArrayBuffer(v: unknown): v is ArrayBuffer | SharedArrayBuffer {
  return v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer);
}

/**
 * A view's bytes as a Uint8Array (offset kept), or null when empty.
 *
 * Reading `.buffer` first matters: JavaScriptCore keeps a small typed
 * array's bytes inside the object until its ArrayBuffer is materialized,
 * then moves them, so an address taken earlier would dangle.
 */
function viewBytes(v: ArrayBufferView): Uint8Array | null {
  const buffer = v.buffer;
  if (v.byteLength === 0) return null;
  return v instanceof Uint8Array ? v : new Uint8Array(buffer, v.byteOffset, v.byteLength);
}

/** `buffer` argument: null, an ArrayBuffer (not shared), or any view. Empty memory is NULL. */
function bufferArg(v: unknown): Uint8Array | null {
  if (v === null) return null;
  if (v instanceof ArrayBuffer) return v.byteLength === 0 ? null : new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return viewBytes(v);
  throw new TypeError("Invalid FFI buffer type, expected null, ArrayBuffer, or ArrayBufferView");
}

function u64Arg(v: unknown, label: string): bigint {
  if (typeof v === "bigint") return BigInt.asUintN(64, v);
  if (typeof v === "number") return BigInt.asUintN(64, integerValue(v));
  throw new TypeError(`Invalid FFI ${label} type, expected unsigned integer`);
}

function i64Arg(v: unknown, label: string): bigint {
  if (typeof v === "bigint") return BigInt.asIntN(64, v);
  if (typeof v === "number") return integerValue(v);
  throw new TypeError(`Invalid FFI ${label} type, expected integer`);
}

/**
 * Converts one argument as Deno does, into what `bun:ffi` takes. For
 * `buffer`, `keep` receives the bytes and `byAddress` passes their address
 * (for calls on a worker thread) instead of the view.
 */
function convertArg(t: NativeType, v: unknown, byAddress: boolean, keep?: unknown[]): unknown {
  switch (t) {
    case "bool":
      if (typeof v !== "boolean") throw new TypeError("Invalid FFI u8 type, expected boolean");
      return v;
    case "u8":
      if (!isUint32(v)) throw new TypeError("Invalid FFI u8 type, expected unsigned integer");
      return v & 0xff;
    case "i8":
      if (!isInt32(v)) throw new TypeError("Invalid FFI i8 type, expected integer");
      return (v << 24) >> 24;
    case "u16":
      if (!isUint32(v)) throw new TypeError("Invalid FFI u16 type, expected unsigned integer");
      return v & 0xffff;
    case "i16":
      if (!isInt32(v)) throw new TypeError("Invalid FFI i16 type, expected integer");
      return (v << 16) >> 16;
    case "u32":
      if (!isUint32(v)) throw new TypeError("Invalid FFI u32 type, expected unsigned integer");
      return v;
    case "i32":
      if (!isInt32(v)) throw new TypeError("Invalid FFI i32 type, expected integer");
      return v;
    case "u64":
      return u64Arg(v, "u64");
    case "usize":
      return u64Arg(v, "usize");
    case "i64":
      return i64Arg(v, "i64");
    case "isize":
      return i64Arg(v, "isize");
    case "f32":
      if (typeof v !== "number") throw new TypeError("Invalid FFI f32 type, expected number");
      return v;
    case "f64":
      if (typeof v !== "number") throw new TypeError("Invalid FFI f64 type, expected number");
      return v;
    case "pointer":
      if (v === null) return null;
      if (!isPointer(v)) throw new TypeError("Invalid FFI pointer type, expected null, or External");
      return toBunPointer(ADDRESS.get(v)!);
    case "function":
      if (v === null) return null;
      if (!isPointer(v)) throw new TypeError("Invalid FFI function type, expected null, or External");
      return toBunPointer(ADDRESS.get(v)!);
    case "buffer": {
      const bytes = bufferArg(v);
      if (bytes === null) return null;
      if (!byAddress) return bytes;
      keep?.push(bytes);
      return ffi().ptr(bytes);
    }
    case "void":
      return undefined;
    default:
      throw structNotSupported();
  }
}

/**
 * A `bun:ffi` result as Deno returns it. A `void` result is `undefined` from
 * a synchronous dlopen symbol and `null` from the other paths (nonblocking
 * calls and `UnsafeFnPointer#call`, whose ops return a serde value).
 */
function convertResult(t: NativeType, v: unknown, voidValue: undefined | null = undefined): unknown {
  switch (t) {
    case "pointer":
    case "buffer":
    case "function":
      return fromBunPointer(v);
    case "u64":
    case "usize":
      return typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt(v as number);
    case "i64":
    case "isize":
      return typeof v === "bigint" ? BigInt.asIntN(64, v) : BigInt(v as number);
    case "void":
      return voidValue;
    default:
      return v;
  }
}

/** A callback argument from `bun:ffi`, as Deno passes it to the JS function. */
function callbackArg(t: NativeType, v: unknown): unknown {
  switch (t) {
    case "pointer":
    case "buffer":
    case "function":
      return fromBunPointer(v);
    case "u64":
    case "usize":
      return typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt(v as number);
    case "i64":
    case "isize":
      return typeof v === "bigint" ? BigInt.asIntN(64, v) : BigInt(v as number);
    case "bool":
      return Boolean(v);
    default:
      return v;
  }
}

function toNumberLoose(v: unknown): number {
  return typeof v === "number" ? v : Number(v);
}

/** A callback's return value, coerced as Deno does (ext/ffi/callback.rs), into what `bun:ffi` takes. */
function callbackResult(t: NativeType, v: unknown): unknown {
  switch (t) {
    case "void":
      return undefined;
    case "bool":
      return Boolean(v);
    case "f32":
    case "f64":
      return toNumberLoose(v);
    case "i8":
      return (toNumberLoose(v) << 24) >> 24;
    case "i16":
      return (toNumberLoose(v) << 16) >> 16;
    case "i32":
      return toNumberLoose(v) | 0;
    case "u8":
      return toNumberLoose(v) & 0xff;
    case "u16":
      return toNumberLoose(v) & 0xffff;
    case "u32":
      return toNumberLoose(v) >>> 0;
    case "i64":
    case "isize":
      return typeof v === "bigint" ? BigInt.asIntN(64, v) : integerValue(toNumberLoose(v));
    case "u64":
    case "usize":
      return typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt.asUintN(64, integerValue(toNumberLoose(v)));
    case "pointer":
    case "function":
      return isPointer(v) ? toBunPointer(ADDRESS.get(v)!) : null;
    case "buffer": {
      if (ArrayBuffer.isView(v)) {
        const bytes = viewBytes(v);
        return bytes ? ffi().ptr(bytes) : null;
      }
      if (v instanceof ArrayBuffer && v.byteLength > 0) return ffi().ptr(new Uint8Array(v));
      return null;
    }
    default:
      throw structNotSupported();
  }
}

/** The function `call(args)` for a definition, bound to a `bun:ffi` function. */
function makeSyncCaller(
  def: { parameters: NativeType[]; result: NativeType },
  fn: AnyFn,
  voidValue: undefined | null = undefined,
): (args: unknown[]) => unknown {
  const { parameters, result } = def;
  const n = parameters.length;
  return (args) => {
    const values: unknown[] = [];
    for (let i = 0; i < n; i++) {
      const t = parameters[i]!;
      if (t !== "void") values.push(convertArg(t, args[i], false));
    }
    return convertResult(result, fn(...values), voidValue);
  };
}

// ---------------------------------------------------------------------------
// Nonblocking calls: a worker pool

const WORKER_SOURCE = `
import { CFunction } from "bun:ffi";
const cache = new Map();
self.onmessage = (event) => {
  const { id, ptr, args, returns, values } = event.data;
  let message;
  try {
    const key = String(ptr) + "|" + args.join(",") + "|" + returns;
    let fn = cache.get(key);
    if (!fn) {
      fn = CFunction({ ptr: typeof ptr === "bigint" ? Number(ptr) : ptr, args, returns });
      cache.set(key, fn);
    }
    message = { id, ok: true, value: fn(...values) };
  } catch (err) {
    message = { id, ok: false, name: err && err.name, message: String(err && err.message !== undefined ? err.message : err) };
  }
  postMessage(message);
};
`;

interface PendingCall {
  resolve(value: unknown): void;
  reject(err: unknown): void;
  /** Buffers passed by address, kept alive until the call settles. */
  keep: unknown[];
}

interface PoolWorker {
  worker: Worker;
  busy: boolean;
  current: number | undefined;
}

interface QueuedCall {
  id: number;
  message: unknown;
}

/** Deno runs nonblocking calls on tokio's blocking pool (512 threads); a few workers cover real use. */
const MAX_WORKERS = 8;

class NonblockingPool {
  #workers: PoolWorker[] = [];
  #pending = new Map<number, PendingCall>();
  #queue: QueuedCall[] = [];
  #nextId = 1;
  #url: string | undefined;

  call(ptr: number | bigint, args: BunType[], returns: BunType, values: unknown[], keep: unknown[]): Promise<unknown> {
    const id = this.#nextId++;
    const message = { id, ptr, args, returns, values };
    return new Promise((resolvePromise, reject) => {
      this.#pending.set(id, { resolve: resolvePromise, reject, keep });
      const idle = this.#workers.find((w) => !w.busy) ?? (this.#workers.length < MAX_WORKERS ? this.#spawn() : undefined);
      if (idle) this.#dispatch(idle, id, message);
      else this.#queue.push({ id, message });
    });
  }

  #spawn(): PoolWorker {
    this.#url ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
    // Bun's own Worker: the pool's workers need bun:ffi only, not buno's polyfill.
    const worker = new BunWorker(this.#url);
    worker.unref();
    const entry: PoolWorker = { worker, busy: false, current: undefined };
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { id: number; ok: boolean; value?: unknown; name?: string; message?: string };
      this.#settle(entry, data.id, (p) => {
        if (data.ok) p.resolve(data.value);
        else {
          const err = data.name === "TypeError" ? new TypeError(data.message) : new Error(data.message);
          p.reject(err);
        }
      });
    };
    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(`Nonblocking FFI call failed: ${event.message}`);
      this.#workers = this.#workers.filter((w) => w !== entry);
      if (entry.current !== undefined) this.#settle(entry, entry.current, (p) => p.reject(err));
      worker.terminate();
    };
    this.#workers.push(entry);
    return entry;
  }

  #dispatch(entry: PoolWorker, id: number, message: unknown): void {
    entry.busy = true;
    entry.current = id;
    // A call in flight keeps the process alive, as Deno's op promise does.
    entry.worker.ref();
    entry.worker.postMessage(message);
  }

  #settle(entry: PoolWorker, id: number, settle: (p: PendingCall) => void): void {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    entry.busy = false;
    entry.current = undefined;
    const next = this.#queue.shift();
    if (next && this.#workers.includes(entry)) this.#dispatch(entry, next.id, next.message);
    else {
      entry.worker.unref();
      if (next) {
        const fresh = this.#workers.find((w) => !w.busy) ?? this.#spawn();
        this.#dispatch(fresh, next.id, next.message);
      }
    }
    if (pending) settle(pending);
  }
}

let pool: NonblockingPool | undefined;

/**
 * Addresses of the live callbacks only the JS thread may call: every
 * `UnsafeCallback` but a `threadSafe()` one with a `void` result. A pool
 * worker that entered one would hang (it belongs to another thread's VM),
 * where Deno hands the call to the JS thread.
 */
const JS_THREAD_CALLBACKS = new Set<bigint>();

function callbackOffThread(): NotSupported {
  return new NotSupported(
    "A nonblocking FFI call cannot be given an UnsafeCallback in buno, unless it comes from UnsafeCallback.threadSafe() and returns void (bun:ffi runs other callbacks on the JS thread only)",
  );
}

/** Starts a call on the pool. Argument errors are thrown here; the callers turn them into rejections. */
function callNonblocking(
  address: bigint,
  def: { parameters: NativeType[]; result: NativeType },
  args: unknown[],
): Promise<unknown> {
  if (JS_THREAD_CALLBACKS.has(address)) throw callbackOffThread();
  const keep: unknown[] = [];
  const values: unknown[] = [];
  for (let i = 0; i < def.parameters.length; i++) {
    const t = def.parameters[i]!;
    if (t === "void") continue;
    const v = args[i];
    if ((t === "function" || t === "pointer") && isPointer(v) && JS_THREAD_CALLBACKS.has(ADDRESS.get(v)!)) {
      throw callbackOffThread();
    }
    values.push(convertArg(t, v, true, keep));
  }
  const ptr = toBunPointer(address);
  if (ptr === null) return Promise.reject(new TypeError("Invalid FFI pointer type, expected null, or External"));
  pool ??= new NonblockingPool();
  return pool
    .call(ptr, bunParams(def.parameters), bunType(def.result), values, keep)
    .then((value) => convertResult(def.result, value, null));
}

// ---------------------------------------------------------------------------
// Compiled functions for arbitrary addresses (UnsafeFnPointer, name aliases)

const C_FUNCTIONS = new Map<string, AnyFn>();

function signatureKey(def: { parameters: NativeType[]; result: NativeType }): string {
  return `${bunParams(def.parameters).join(",")}:${bunType(def.result)}`;
}

function cFunction(address: bigint, def: { parameters: NativeType[]; result: NativeType }): AnyFn {
  const key = `${address}|${signatureKey(def)}`;
  let fn = C_FUNCTIONS.get(key);
  if (!fn) {
    const ptr = toBunPointer(address);
    fn = ffi().CFunction({
      ptr: typeof ptr === "bigint" ? Number(ptr) : ptr,
      args: bunParams(def.parameters),
      returns: bunType(def.result),
    } as unknown as Parameters<BunFFI["CFunction"]>[0]) as unknown as AnyFn;
    C_FUNCTIONS.set(key, fn);
  }
  return fn;
}

// ---------------------------------------------------------------------------
// Library loading

const PROBE_SYMBOL = "__buno_ffi_probe__";

interface BunLibrary {
  symbols: Record<string, AnyFn & { ptr?: number | null }>;
  close(): void;
}

/**
 * The system's text for a Win32 error code, as `FormatMessageW` gives it
 * (trailing "\r\n" included), which is what Deno prints; `undefined` if
 * the lookup fails.
 */
function windowsErrorText(code: number): string | undefined {
  try {
    const { dlopen } = ffi();
    const k32 = dlopen("kernel32.dll", {
      FormatMessageW: { args: ["u32", "ptr", "u32", "u32", "ptr", "u32", "ptr"], returns: "u32" },
    });
    try {
      const FORMAT_MESSAGE_FROM_SYSTEM = 0x1000;
      const FORMAT_MESSAGE_IGNORE_INSERTS = 0x200;
      const buffer = new Uint16Array(1024);
      const length = (k32.symbols.FormatMessageW as (...a: unknown[]) => number)(
        FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        null,
        code,
        0,
        buffer,
        buffer.length,
        null,
      );
      return length > 0 ? String.fromCharCode(...buffer.subarray(0, length)) : undefined;
    } finally {
      k32.close();
    }
  } catch {
    return undefined;
  }
}

function libraryOpenError(path: string, err: unknown): Error {
  // bun:ffi reports signature problems as TypeErrors and a library that does
  // not open as an Error ("Failed to open library ...").
  if (err instanceof TypeError) return err;
  const message = (err as Error)?.message ?? String(err);
  const m = /^Failed to open library "[^"]*": ([\s\S]*)$/.exec(message);
  let detail = m ? m[1]! : message;
  if (process.platform === "win32") {
    // Bun says "error code 126"; Deno prints the system text once, after a
    // single prefix (its Windows open error does not repeat it).
    const code = /error code (\d+)/.exec(detail);
    const text = code ? windowsErrorText(Number(code[1])) : undefined;
    return new Error(`Could not open library: ${text ?? detail}`);
  }
  // Bun reports the cwd-relative retry (`<cwd>/<name>: ...`) for a bare name.
  const absolute = resolve(path);
  if (absolute !== path && detail.startsWith(`${absolute}:`)) detail = path + detail.slice(absolute.length);
  return new Error(`Could not open library: Could not open library: ${detail}`);
}

/**
 * glibc's dlerror() names a library by its loaded path (`libc.so.6` is
 * `/usr/lib/libc.so.6`). A bare name is resolved against the files mapped
 * into the process: the directory of a mapping that holds `name` (as a
 * file or a symlink to the mapping).
 */
function loadedLibraryPath(name: string): string {
  if (name.includes("/")) return name;
  try {
    const maps = readFileSync("/proc/self/maps", "utf8");
    const seen = new Set<string>();
    for (const line of maps.split("\n")) {
      const file = line.slice(line.indexOf("/"));
      if (!line.includes("/") || seen.has(file)) continue;
      seen.add(file);
      const candidate = join(dirname(file), name);
      try {
        if (realpathSync(candidate) === realpathSync(file)) return candidate;
      } catch {
        // not in this directory
      }
    }
  } catch {
    // no /proc: keep the name
  }
  return name;
}

function missingSymbolDetail(path: string, symbol: string): string {
  switch (process.platform) {
    case "win32": {
      // Rust's io::Error display: the system text without its line break.
      const text = windowsErrorText(127)?.trimEnd() ?? "The specified procedure could not be found.";
      return `${text} (os error 127)`;
    }
    case "darwin":
      return `dlsym(${path}, ${symbol}): symbol not found`;
    default:
      return `${loadedLibraryPath(path)}: undefined symbol: ${symbol}`;
  }
}

function registerSymbolError(path: string, symbol: string): Error {
  return new Error(
    `Failed to register symbol ${symbol}: Could not obtain symbol from the library: ${missingSymbolDetail(path, symbol)}`,
  );
}

/**
 * Opens `path` with `bun:ffi`, binding each native name once (with the
 * first function's signature, or a placeholder for statics). Missing
 * optional symbols are left out; a missing required one throws Deno's error.
 */
function openLibrary(
  path: string,
  natives: Map<string, { args: BunType[]; returns: BunType; optional: boolean }>,
): { lib: BunLibrary; missing: Set<string> } {
  const { dlopen } = ffi();
  const missing = new Set<string>();
  for (;;) {
    const defs: Record<string, { args: BunType[]; returns: BunType }> = {};
    for (const [name, def] of natives) {
      if (!missing.has(name)) defs[name] = { args: def.args, returns: def.returns };
    }
    const probing = Object.keys(defs).length === 0;
    // bun:ffi needs at least one symbol; a name that cannot exist still tells
    // "library missing" apart from "symbol missing".
    if (probing) defs[PROBE_SYMBOL] = { args: [], returns: "void" };
    try {
      const lib = dlopen(path, defs as Parameters<BunFFI["dlopen"]>[1]) as unknown as BunLibrary;
      return { lib, missing };
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      const sym = /^Symbol "(.*)" not found in /.exec(message)?.[1];
      if (sym === undefined) throw libraryOpenError(path, err);
      if (sym === PROBE_SYMBOL && probing) return { lib: { symbols: {}, close() {} }, missing };
      const def = natives.get(sym);
      if (!def || !def.optional || missing.has(sym)) throw registerSymbolError(path, sym);
      missing.add(sym);
    }
  }
}

function readStatic(type: unknown, address: number): unknown {
  const t = parseType(type);
  if (typeof t === "object") throw new TypeError("Invalid FFI static type 'struct'");
  const { read } = ffi();
  switch (t) {
    case "void":
      throw new TypeError("Invalid FFI static type 'void'");
    case "bool":
      return read.u8(address, 0) !== 0;
    case "u8":
      return read.u8(address, 0);
    case "i8":
      return read.i8(address, 0);
    case "u16":
      return read.u16(address, 0);
    case "i16":
      return read.i16(address, 0);
    case "u32":
      return read.u32(address, 0);
    case "i32":
      return read.i32(address, 0);
    case "u64":
    case "usize":
      return BigInt.asUintN(64, BigInt(read.u64(address, 0)));
    case "i64":
    case "isize":
      return BigInt.asIntN(64, BigInt(read.i64(address, 0)));
    case "f32":
      return read.f32(address, 0);
    case "f64":
      return read.f64(address, 0);
    default:
      // pointer, buffer, function: the symbol's own address.
      return makePointer(BigInt(address));
  }
}

/** A function whose `name` is "" (Deno's symbol functions are anonymous). */
function anonymous<T extends AnyFn>(fn: T): T {
  return fn;
}

export class DynamicLibrary {
  #lib: BunLibrary | undefined;
  #closed = false;
  // Deno's class field starts as `{ __proto__: null }`, then op_ffi_load
  // replaces it with an ordinary object.
  // Typed loosely here; the precise per-definition types arrive with buno/types.
  // deno-lint-ignore no-explicit-any
  symbols: Record<string, any> = {};

  constructor(path: string, symbols: Record<string, unknown>) {
    if (typeof symbols !== "object" || symbols === null) {
      const got = symbols === null ? "null" : typeof symbols;
      throw new TypeError(`serde_v8 error: invalid type; expected: object, got: ${got}`);
    }
    path = String(path);

    // 1. Deserialize every definition (serde runs before the library opens).
    const keys = Object.keys(symbols);
    const defs = new Map<string, FunctionDef | StaticDef>();
    for (const key of keys) {
      const raw = symbols[key];
      if (raw === undefined) continue;
      defs.set(key, parseSymbolDef(raw));
    }

    // 2. Open the library, resolving each native name once.
    const natives = new Map<string, { args: BunType[]; returns: BunType; optional: boolean }>();
    const firstUser = new Map<string, string>();
    for (const [key, def] of defs) {
      const native = def.name ?? key;
      let entry = natives.get(native);
      if (!entry) {
        // Statics and struct signatures only need the address: a placeholder.
        entry = { args: [], returns: "void", optional: true };
        natives.set(native, entry);
      }
      entry.optional &&= def.optional;
      if (!firstUser.has(native) && def.kind === "function" && !usesStruct(def)) {
        entry.args = bunParams(def.parameters);
        entry.returns = bunType(def.result);
        firstUser.set(native, key);
      }
    }
    const { lib, missing } = openLibrary(path, natives);
    this.#lib = lib;

    const out = this.symbols;
    const addressOf = (native: string): bigint => {
      const p = lib.symbols[native]?.ptr;
      return typeof p === "bigint" ? p : BigInt(p ?? 0);
    };

    // 3. Synchronous functions and missing optional functions (op_ffi_load).
    for (const [key, def] of defs) {
      if (def.kind !== "function") continue;
      const native = def.name ?? key;
      if (missing.has(native)) {
        if (!def.optional) throw registerSymbolError(path, native);
        out[key] = null;
        continue;
      }
      for (const t of [...def.parameters, def.result]) checkStructFields(t);
      if (def.nonblocking) continue;
      if (usesStruct(def)) {
        out[key] = anonymous((..._args: unknown[]) => {
          throw structNotSupported();
        });
        continue;
      }
      const sameSignature = firstUser.get(native) === key;
      const fn = sameSignature ? lib.symbols[native]! : cFunction(addressOf(native), def);
      const call = makeSyncCaller(def, fn);
      out[key] = anonymous((...args: unknown[]) => call(args));
    }

    // 4. Statics and nonblocking functions (DynamicLibrary's constructor loop).
    for (const key of keys) {
      const raw = symbols[key];
      if (raw === undefined) throw new TypeError("Reflect.has called on non-object");
      const def = defs.get(key)!;
      const native = def.name ?? key;
      if (def.kind === "static") {
        if (def.type === "void") throw new TypeError("Foreign symbol of type 'void' is not supported");
        let value: unknown;
        if (missing.has(native)) {
          if (!def.optional) throw registerSymbolError(path, native);
          value = null;
        } else {
          value = readStatic(def.type, toBunAddress(addressOf(native)));
        }
        Object.defineProperty(out, key, { configurable: false, enumerable: true, writable: false, value });
        continue;
      }
      if (!def.nonblocking || missing.has(native)) continue;
      const address = addressOf(native);
      const structs = usesStruct(def);
      // Deno defines it as `{ value: (...parameters) => ... }`, so its name is "value".
      const holder = {
        value: (...parameters: unknown[]): Promise<unknown> => {
          if (this.#closed) return Promise.reject(new BadResource("Bad resource ID"));
          if (structs) return Promise.reject(structNotSupported());
          try {
            return callNonblocking(address, def, parameters);
          } catch (err) {
            return Promise.reject(err);
          }
        },
      };
      Object.defineProperty(out, key, { configurable: false, enumerable: true, writable: false, value: holder.value });
    }
  }

  close(): void {
    if (this.#closed) throw new BadResource("Bad resource ID");
    this.#closed = true;
    // Deno drops (dlcloses) the library handle; bound symbols keep their code
    // pointers, which stay callable while the library remains mapped (libc
    // always is), on both runtimes. Swamp opens and closes libc per call.
    const lib = this.#lib;
    this.#lib = undefined;
    lib?.close();
  }
}

/** `Deno.dlopen(path, symbols)`. */
export function dlopen(path: string | URL, symbols: Record<string, unknown>): DynamicLibrary {
  return new DynamicLibrary(pathFromURL(path), symbols);
}

// ---------------------------------------------------------------------------
// UnsafePointer

function bufferSourceByteLength(v: unknown): number {
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (isAnyArrayBuffer(v)) return v.byteLength;
  // V8 prints a primitive receiver bare (a string without quotes).
  const receiver = typeof v === "object" && v !== null ? `#<${(v as object).constructor?.name ?? "Object"}>` : String(v);
  throw new TypeError(`Method get ArrayBuffer.prototype.byteLength called on incompatible receiver ${receiver}`);
}

/** `u64` from `UnsafePointer.create()`'s `#[bigint] usize` argument. */
function createAddress(value: unknown): bigint {
  if (typeof value === "bigint") return BigInt.asUintN(64, value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return 0n;
    if (value >= 18446744073709551615) return U64_MAX;
    return BigInt.asUintN(64, integerValue(value));
  }
  throw new TypeError("expected u64");
}

export class UnsafePointer {
  static create(value: bigint): PointerValue {
    return makePointer(createAddress(value));
  }

  static equals(a: PointerValue, b: PointerValue): boolean {
    if (a === null || b === null) return a === b;
    return opPointer(a) === opPointer(b);
  }

  static of(value: unknown): PointerValue {
    if (UnsafeCallback.prototype.isPrototypeOf(value as object)) return (value as UnsafeCallback).pointer;
    let address: bigint;
    if (ArrayBuffer.isView(value)) {
      if ((value as { length?: number }).length === 0) {
        // op_ffi_ptr_of_exact: the backing store's base address, or NULL.
        address = value.buffer.byteLength === 0 ? 0n : BigInt(ffi().ptr(new Uint8Array(value.buffer)));
      } else {
        const bytes = viewBytes(value);
        address = bytes === null ? 0n : BigInt(ffi().ptr(bytes));
      }
    } else if (isAnyArrayBuffer(value)) {
      address = value.byteLength === 0 ? 0n : BigInt(ffi().ptr(new Uint8Array(value)));
    } else {
      throw new TypeError(
        `Cannot access pointer: expected 'ArrayBuffer', 'SharedArrayBuffer', 'ArrayBufferView' or 'UnsafeCallbackPrototype', received ${typeof value}`,
      );
    }
    const pointer = makePointer(address);
    if (pointer) POINTER_TO_BUFFER.set(pointer, value);
    return pointer;
  }

  static offset(value: PointerObject, offset: number | bigint): PointerValue {
    const address = opPointer(value);
    const delta = opIsize(offset);
    if (address === 0n) throw new TypeError("Invalid pointer to offset, pointer is null");
    return makePointer(address + delta);
  }

  static value(value: PointerValue | UnsafeCallback): bigint {
    if (UnsafeCallback.prototype.isPrototypeOf(value as object)) value = (value as UnsafeCallback).pointer;
    return opPointer(value);
  }
}

// ---------------------------------------------------------------------------
// UnsafePointerView

/** Converts an op's (pointer, offset) pair and checks for NULL; returns the address to read. */
function readAddress(pointer: unknown, offset: unknown, kind: string): number {
  const address = opPointer(pointer);
  const delta = opIsize(offset);
  if (address === 0n) throw new TypeError(`Invalid ${kind} pointer, pointer is null`);
  return toBunAddress(address + delta);
}

function cstrRead(pointer: unknown, offset: unknown): string {
  const address = readAddress(pointer, offset, "CString");
  return String(new (ffi().CString)(address as never));
}

function getBuf(pointer: unknown, offset: unknown, byteLength: unknown): ArrayBuffer {
  const address = opPointer(pointer);
  const delta = opIsize(offset);
  const length = opUsize(byteLength);
  if (address === 0n) throw new TypeError("Invalid ArrayBuffer pointer, pointer is null");
  if (length === 0) return new ArrayBuffer(0);
  return ffi().toArrayBuffer(toBunAddress(address + delta) as never, 0, length);
}

function copyInto(pointer: unknown, destination: unknown, offset: unknown): void {
  const length = bufferSourceByteLength(destination);
  const address = opPointer(pointer);
  const delta = opIsize(offset);
  if (address === 0n) throw new TypeError("Invalid ArrayBuffer pointer, pointer is null");
  if (length === 0) return;
  const source = new Uint8Array(ffi().toArrayBuffer(toBunAddress(address + delta) as never, 0, length));
  const target = ArrayBuffer.isView(destination)
    ? new Uint8Array(destination.buffer, destination.byteOffset, destination.byteLength)
    : new Uint8Array(destination as ArrayBuffer);
  target.set(source);
}

/** `BigInt(offset)` with V8's RangeError wording for a non-integral number. */
function toBigIntOffset(offset: unknown): bigint {
  if (typeof offset === "number" && !Number.isInteger(offset)) {
    throw new RangeError(`The number ${offset} cannot be converted to a BigInt because it is not an integer`);
  }
  return BigInt(offset as bigint);
}

export class UnsafePointerView {
  pointer: PointerObject;

  constructor(pointer: PointerObject) {
    this.pointer = pointer;
  }

  getBool(offset = 0): boolean {
    return ffi().read.u8(readAddress(this.pointer, offset, "bool") as never, 0) !== 0;
  }

  getUint8(offset = 0): number {
    return ffi().read.u8(readAddress(this.pointer, offset, "u8") as never, 0);
  }

  getInt8(offset = 0): number {
    return ffi().read.i8(readAddress(this.pointer, offset, "i8") as never, 0);
  }

  getUint16(offset = 0): number {
    return ffi().read.u16(readAddress(this.pointer, offset, "u16") as never, 0);
  }

  getInt16(offset = 0): number {
    return ffi().read.i16(readAddress(this.pointer, offset, "i16") as never, 0);
  }

  getUint32(offset = 0): number {
    return ffi().read.u32(readAddress(this.pointer, offset, "u32") as never, 0);
  }

  getInt32(offset = 0): number {
    return ffi().read.i32(readAddress(this.pointer, offset, "i32") as never, 0);
  }

  getBigUint64(offset: number | bigint = 0): bigint {
    // Deno converts with BigInt() first (a non-integer offset is a RangeError).
    const big = toBigIntOffset(offset);
    return BigInt.asUintN(64, BigInt(ffi().read.u64(readAddress(this.pointer, big, "u64") as never, 0)));
  }

  getBigInt64(offset: number | bigint = 0): bigint {
    const big = toBigIntOffset(offset);
    return BigInt.asIntN(64, BigInt(ffi().read.i64(readAddress(this.pointer, big, "i64") as never, 0)));
  }

  getFloat32(offset = 0): number {
    return ffi().read.f32(readAddress(this.pointer, offset, "f32") as never, 0);
  }

  getFloat64(offset = 0): number {
    return ffi().read.f64(readAddress(this.pointer, offset, "f64") as never, 0);
  }

  getPointer(offset = 0): PointerValue {
    // read.u64, not read.ptr: read.ptr loses addresses past 2^53.
    const address = readAddress(this.pointer, offset, "pointer");
    return makePointer(BigInt(ffi().read.u64(address as never, 0)));
  }

  getCString(offset = 0): string {
    return cstrRead(this.pointer, offset);
  }

  static getCString(pointer: PointerObject, offset = 0): string {
    return cstrRead(pointer, offset);
  }

  getArrayBuffer(byteLength: number, offset = 0): ArrayBuffer {
    return getBuf(this.pointer, offset, byteLength);
  }

  static getArrayBuffer(pointer: PointerObject, byteLength: number, offset = 0): ArrayBuffer {
    return getBuf(pointer, offset, byteLength);
  }

  copyInto(destination: ArrayBuffer | ArrayBufferView, offset = 0): void {
    copyInto(this.pointer, destination, offset);
  }

  static copyInto(pointer: PointerObject, destination: ArrayBuffer | ArrayBufferView, offset = 0): void {
    copyInto(pointer, destination, offset);
  }
}

// ---------------------------------------------------------------------------
// UnsafeFnPointer

interface CallDefinition {
  parameters: readonly unknown[];
  result: unknown;
  nonblocking?: boolean;
}

/** Parses the `parameters`/`result` of a call or callback definition (op argument). */
function parseCallDefinition(def: unknown): { parameters: NativeType[]; result: NativeType; nonblocking: boolean } {
  const parsed = parseFunctionDef(def);
  return { parameters: parsed.parameters, result: parsed.result, nonblocking: parsed.nonblocking };
}

export class UnsafeFnPointer {
  pointer: PointerObject;
  definition: CallDefinition;

  constructor(pointer: PointerObject, definition: CallDefinition) {
    this.pointer = pointer;
    this.definition = definition;
    if (definition === null || definition === undefined) {
      throw new TypeError(`Cannot read properties of ${definition} (reading 'result')`);
    }
  }

  call(...parameters: unknown[]): unknown {
    const address = opPointer(this.pointer);
    const def = parseCallDefinition(this.definition);
    const structs = usesStruct(def);
    if (this.definition.nonblocking) {
      if (structs) return Promise.reject(structNotSupported());
      try {
        return callNonblocking(address, def, parameters);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (structs) throw structNotSupported();
    // Deno would call address 0 and crash.
    if (address === 0n) throw new TypeError("Invalid FFI pointer type, expected null, or External");
    return makeSyncCaller(def, cFunction(address, def), null)(parameters);
  }
}

// ---------------------------------------------------------------------------
// UnsafeCallback

type BunJSCallback = InstanceType<BunFFI["JSCallback"]>;

/** Set while `UnsafeCallback.threadSafe()` constructs its callback. */
let constructingThreadSafe = false;

export class UnsafeCallback {
  #refcount = 0;
  /** ref() has been called at least once (Deno's ref op exists). */
  #refOp = false;
  #keepAlive: ReturnType<typeof setInterval> | undefined;
  #callback: BunJSCallback | undefined;
  #address = 0n;
  #closed = false;
  definition: CallDefinition;
  callback: AnyFn;
  pointer: PointerObject;

  constructor(definition: CallDefinition, callback: AnyFn) {
    if (definition === null || definition === undefined) {
      throw new TypeError(`Cannot read properties of ${definition} (reading 'nonblocking')`);
    }
    if (definition.nonblocking) {
      throw new TypeError("Cannot construct UnsafeCallback: cannot be nonblocking");
    }
    const def = parseCallDefinition(definition);
    if (typeof callback !== "function") throw new TypeError("expected Function");
    for (const t of [...def.parameters, def.result]) checkStructFields(t);
    if (usesStruct(def)) throw structNotSupported();

    const { parameters, result } = def;
    const invoke = (...args: unknown[]): unknown => {
      const values: unknown[] = [];
      let native = 0;
      for (const t of parameters) values.push(t === "void" ? undefined : callbackArg(t, args[native++]));
      return callbackResult(result, callback(...values));
    };
    const threadsafe = constructingThreadSafe && result === "void";
    this.#callback = new (ffi().JSCallback)(invoke, {
      args: bunParams(parameters),
      returns: bunType(result),
      threadsafe,
    } as ConstructorParameters<BunFFI["JSCallback"]>[1]);
    this.definition = definition;
    this.callback = callback;
    this.pointer = fromBunPointer(this.#callback.ptr)!;
    this.#address = ADDRESS.get(this.pointer)!;
    if (!threadsafe) JS_THREAD_CALLBACKS.add(this.#address);
  }

  static threadSafe(definition: CallDefinition, callback: AnyFn): UnsafeCallback {
    constructingThreadSafe = true;
    let cb: UnsafeCallback;
    try {
      cb = new UnsafeCallback(definition, callback);
    } finally {
      constructingThreadSafe = false;
    }
    cb.ref();
    return cb;
  }

  ref(): number {
    if (this.#refcount++ === 0) {
      if (!this.#closed) {
        // Deno keeps the event loop alive with a pending op while referenced.
        this.#keepAlive = setInterval(() => {}, 0x7fffffff);
      } else if (!this.#refOp) {
        // Deno starts that op on the first ref(): for a closed callback it
        // rejects (unhandled), and a closed callback never holds the loop.
        void Promise.reject(new BadResource("Bad resource ID"));
      }
      this.#refOp = true;
    }
    return this.#refcount;
  }

  unref(): number {
    if (this.#refcount > 0 && --this.#refcount === 0) this.#stopKeepAlive();
    return this.#refcount;
  }

  close(): void {
    if (this.#closed) throw new BadResource("Bad resource ID");
    this.#closed = true;
    this.#refcount = 0;
    this.#stopKeepAlive();
    JS_THREAD_CALLBACKS.delete(this.#address);
    this.#callback?.close();
    this.#callback = undefined;
  }

  #stopKeepAlive(): void {
    if (this.#keepAlive !== undefined) clearInterval(this.#keepAlive);
    this.#keepAlive = undefined;
  }
}
