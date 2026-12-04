/**
 * `readFile*`, `readTextFile*`, `writeFile*`, `writeTextFile*` (item 46 §3.3).
 *
 * Measured on Deno 2.9.8: a leading BOM is kept (U+FEFF); invalid UTF-8
 * becomes U+FFFD; reading a directory throws `IsADirectory`; `writeFile`
 * defaults to `create: true` and truncates unless `append`; `createNew` on
 * an existing file throws `AlreadyExists`; `create: false` on a missing file
 * throws `NotFound`; `mode` is applied with `fchmod` after opening, so it is
 * exact (not masked by umask) and also updates an existing file. Errors use
 * the ops `readfile` / `writefile`. An aborted `signal` rejects with its
 * reason, before and after the operation.
 */

import * as fs from "node:fs";
import { mapError } from "../errors.ts";
import {
  checkAborted,
  decodeUtf8,
  isWindows,
  openFdSync,
  openFlags,
  openHandle,
  toPath,
  toUint8Array,
} from "./_util.ts";

export interface ReadFileOptions {
  signal?: AbortSignal;
}

export interface WriteFileOptions {
  append?: boolean;
  create?: boolean;
  createNew?: boolean;
  mode?: number;
  signal?: AbortSignal;
}

export function readFileSync(path: string | URL): Uint8Array {
  const p = toPath(path, "readfile");
  try {
    return toUint8Array(fs.readFileSync(p));
  } catch (err) {
    throw mapError(err, "readfile", p);
  }
}

async function readFileBytes(path: string | URL, options: ReadFileOptions | undefined): Promise<Uint8Array> {
  const signal = options?.signal;
  checkAborted(signal);
  const p = toPath(path, "readfile");
  try {
    return toUint8Array(await fs.promises.readFile(p, signal ? { signal } : undefined));
  } catch (err) {
    checkAborted(signal);
    throw mapError(err, "readfile", p);
  } finally {
    checkAborted(signal);
  }
}

export function readFile(path: string | URL, options?: ReadFileOptions): Promise<Uint8Array> {
  return readFileBytes(path, options);
}

/**
 * V8's maximum string length (`String::kMaxLength` on 64-bit). Deno refuses
 * to decode a larger file into a string; JavaScriptCore's limit differs, so
 * the check is reproduced here.
 */
const V8_STRING_MAX_LENGTH = 536870888;

function decodeText(bytes: Uint8Array): string {
  if (bytes.byteLength > V8_STRING_MAX_LENGTH) {
    throw new TypeError("buffer exceeds maximum length");
  }
  return decodeUtf8(bytes);
}

export function readTextFileSync(path: string | URL): string {
  return decodeText(readFileSync(path));
}

export async function readTextFile(path: string | URL, options?: ReadFileOptions): Promise<string> {
  return decodeText(await readFileBytes(path, options));
}

function writeFlags(options: WriteFileOptions): number {
  const append = options.append ?? false;
  return openFlags({
    write: true,
    append,
    create: options.create ?? true,
    createNew: options.createNew ?? false,
    truncate: !append,
  });
}

function isReadableStream(data: unknown): data is ReadableStream<Uint8Array> {
  return typeof ReadableStream !== "undefined" && data instanceof ReadableStream;
}

function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError("expected typed ArrayBufferView");
}

export function writeFileSync(path: string | URL, data: Uint8Array, options: WriteFileOptions = {}): void {
  checkAborted(options.signal);
  const p = toPath(path, "writefile");
  const bytes = asBytes(data);
  let fd: number | undefined;
  try {
    fd = openFdSync(p, writeFlags(options), options.mode ?? 0o666);
    if (options.mode !== undefined && !isWindows) fs.fchmodSync(fd, options.mode);
    let off = 0;
    while (off < bytes.byteLength) {
      off += fs.writeSync(fd, bytes, off, bytes.byteLength - off);
    }
  } catch (err) {
    throw mapError(err, "writefile", p);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function writeFile(
  path: string | URL,
  data: Uint8Array | ReadableStream<Uint8Array>,
  options: WriteFileOptions = {},
): Promise<void> {
  const signal = options.signal;
  checkAborted(signal);
  const p = toPath(path, "writefile");
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openHandle(p, writeFlags(options), options.mode ?? 0o666);
    if (options.mode !== undefined && !isWindows) await handle.chmod(options.mode);
    if (isReadableStream(data)) {
      const reader = data.getReader();
      const onAbort = () => {
        reader.cancel(signal?.reason).catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (true) {
          checkAborted(signal);
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = asBytes(value);
          let off = 0;
          while (off < chunk.byteLength) {
            const { bytesWritten } = await handle.write(chunk, off, chunk.byteLength - off);
            off += bytesWritten;
          }
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
    } else {
      const bytes = asBytes(data);
      let off = 0;
      while (off < bytes.byteLength) {
        checkAborted(signal);
        const { bytesWritten } = await handle.write(bytes, off, bytes.byteLength - off);
        off += bytesWritten;
      }
    }
  } catch (err) {
    checkAborted(signal);
    throw mapError(err, "writefile", p);
  } finally {
    await handle?.close();
  }
  checkAborted(signal);
}

const encoder = new TextEncoder();

export function writeTextFileSync(path: string | URL, data: string, options: WriteFileOptions = {}): void {
  writeFileSync(path, encoder.encode(String(data)), options);
}

export function writeTextFile(
  path: string | URL,
  data: string | ReadableStream<string>,
  options: WriteFileOptions = {},
): Promise<void> {
  if (isReadableStream(data)) {
    return writeFile(path, (data as ReadableStream<string>).pipeThrough(new TextEncoderStream()), options);
  }
  return writeFile(path, encoder.encode(String(data)), options);
}
