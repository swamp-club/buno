/** Shared helpers for the filesystem adapters (item 46 §3.3). */

import * as fs from "node:fs";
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

/** Deno's message (Rust's, per platform) keeps the NUL byte in the quoted path. */
function nulByte(context: string): TypeError {
  const reason = isWindows
    ? "strings passed to WinAPI cannot contain NULs"
    : "file name contained an unexpected NUL byte";
  const err = new TypeError(`${reason}: ${context}`) as TypeError & {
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

/**
 * Bun on Windows rejects O_TRUNC without O_CREAT with EINVAL; Rust opens
 * such a file with TRUNCATE_EXISTING. Those opens drop O_TRUNC and
 * truncate the descriptor right after.
 */
function truncatesAfterOpen(flags: number): boolean {
  return isWindows && (flags & constants.O_TRUNC) !== 0 && (flags & constants.O_CREAT) === 0;
}

/** `fs.openSync` with Rust's `OpenOptions` behavior for `flags` from `openFlags`. */
export function openFdSync(path: string, flags: number, mode: number): number {
  if (!truncatesAfterOpen(flags)) return fs.openSync(path, flags, mode);
  const fd = fs.openSync(path, flags & ~constants.O_TRUNC, mode);
  try {
    fs.ftruncateSync(fd, 0);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

/** Async counterpart of `openFdSync`, as a `FileHandle`. */
export async function openHandle(path: string, flags: number, mode: number): Promise<fs.promises.FileHandle> {
  if (!truncatesAfterOpen(flags)) return await fs.promises.open(path, flags, mode);
  const handle = await fs.promises.open(path, flags & ~constants.O_TRUNC, mode);
  try {
    await handle.truncate(0);
  } catch (err) {
    await handle.close();
    throw err;
  }
  return handle;
}

/** Async counterpart of `openFdSync`, as a descriptor. */
export function openFd(path: string, flags: number, mode: number): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!truncatesAfterOpen(flags)) {
      fs.open(path, flags, mode, (err, fd) => (err ? reject(err) : resolve(fd)));
      return;
    }
    fs.open(path, flags & ~constants.O_TRUNC, mode, (err, fd) => {
      if (err) return reject(err);
      fs.ftruncate(fd, 0, (terr) => {
        if (!terr) return resolve(fd);
        fs.close(fd, () => reject(terr));
      });
    });
  });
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
