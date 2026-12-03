/** Shared helpers for the filesystem adapters (item 46 §3.3). */

import { constants } from "node:fs";
import { mapError, pathFromURL } from "../errors.ts";

/**
 * Converts a Deno path argument to a string: `URL` → path with Deno's
 * validation, anything else through `String()` (Deno's ops coerce, so
 * `Deno.statSync(5)` stats "5"). A NUL byte throws Deno's `TypeError`.
 */
export function toPath(p: string | URL, op: string): string {
  const s = coercePath(p);
  if (s.includes("\0")) throw nulByte(`${op} '${s}'`);
  return s;
}

/** Two-path ops (`rename`, `copy`, `link`, `symlink`): the message names both paths. */
export function toPathPair(a: string | URL, b: string | URL, op: string): [string, string] {
  const from = coercePath(a);
  const to = coercePath(b);
  if (from.includes("\0") || to.includes("\0")) throw nulByte(`${op} '${from}' -> '${to}'`);
  return [from, to];
}

function coercePath(p: string | URL): string {
  return p instanceof URL ? pathFromURL(p) : String(p);
}

/** Deno's message keeps the NUL byte in the quoted path. */
function nulByte(context: string): TypeError {
  const err = new TypeError(`file name contained an unexpected NUL byte: ${context}`) as TypeError & {
    code?: string;
  };
  err.code = "EINVAL";
  return err;
}

/** Runs a synchronous node:fs call, translating errno errors with Deno's op suffix. */
export function sync<T>(fn: () => T, op: string, path?: string, dest?: string): T {
  try {
    return fn();
  } catch (err) {
    throw mapError(err, op, path, dest);
  }
}

/** Async counterpart of `sync`. */
export async function async<T>(fn: () => Promise<T>, op: string, path?: string, dest?: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapError(err, op, path, dest);
  }
}

/** Wraps a buffer from node:fs as a plain `Uint8Array` (Deno never returns a `Buffer`). */
export function toUint8Array(buf: Uint8Array): Uint8Array {
  if (Object.getPrototypeOf(buf) === Uint8Array.prototype) return buf;
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer as ArrayBuffer, 0, buf.byteLength);
  }
  return new Uint8Array(buf);
}

export interface OpenOptions {
  read?: boolean;
  write?: boolean;
  append?: boolean;
  truncate?: boolean;
  create?: boolean;
  createNew?: boolean;
  mode?: number;
}

/** Rust `OpenOptions` semantics → numeric node:fs flags. */
export function openFlags(o: OpenOptions): number {
  const write = !!o.write || !!o.append;
  let flags: number;
  if (o.read && write) flags = constants.O_RDWR;
  else if (write) flags = constants.O_WRONLY;
  else flags = constants.O_RDONLY;
  if (o.append) flags |= constants.O_APPEND;
  if (o.createNew) {
    flags |= constants.O_CREAT | constants.O_EXCL;
  } else {
    if (o.create) flags |= constants.O_CREAT;
    if (o.truncate) flags |= constants.O_TRUNC;
  }
  return flags;
}

/** Throws the abort reason if the signal has been aborted (Deno's `signal.throwIfAborted()`). */
export function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The signal has been aborted", "AbortError");
}

export const isWindows = process.platform === "win32";

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Deno's text decoding: lossy UTF-8 (U+FFFD), BOM kept. */
export function decodeUtf8(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

/** Deno's `toUnixTimeFromEpoch`: a `Date` or seconds → seconds (fractional) for node:fs. */
export function toSeconds(value: number | Date): number {
  if (value instanceof Date) return value.getTime() / 1000;
  return Number(value);
}
