/**
 * `Deno.FsFile`, `Deno.SeekMode`, `open*`, `create*` (item 46 §3.3), the
 * non-lock surface (locks arrive in Phase 2, item 29).
 *
 * node:fs has no `lseek`, so each file keeps its own cursor and passes
 * explicit positions to `fs.read`/`fs.write`; `SeekMode.End` uses `fstat`;
 * in append mode the cursor moves to the end after each write. Files that
 * cannot be positioned (pipes, FIFOs, terminals) fall back to the kernel
 * offset (`position: null`) the first time a positioned call reports
 * `ESPIPE`. Async operations on one file run in order, as Deno serializes
 * ops on a resource.
 *
 * Measured on Deno 2.9.8: `read` returns `null` at EOF and `0` for an empty
 * buffer; seeking before the start throws `TypeError`; a second `close()`
 * and any use after close throw `BadResource`; opening with no access flag
 * set throws `Error`; taking `readable`/`writable` hands the file to the
 * stream, which closes it at the end.
 */

import * as fs from "node:fs";
import * as tty from "node:tty";
import { BadResource, mapError } from "../errors.ts";
import { openFlags, type OpenOptions, toPath, toSeconds } from "./_util.ts";
import { coerceLen, type FileInfo, toFileInfo } from "./metadata.ts";

export const SeekMode = {
  0: "Start",
  1: "Current",
  2: "End",
  Start: 0,
  Current: 1,
  End: 2,
} as const;

export type SeekModeValue = 0 | 1 | 2;

/** Private construction key (Deno's `fsFileConstructorKey`); `Symbol.for(...)` must not work. */
const fsFileConstructorKey = Symbol("Deno.internal.FsFile");

/** Internal descriptor access for other buno modules (stdio, command). Not on `Deno`. */
export const kFd = Symbol("buno.fd");

const READ_CHUNK = 64 * 1024;

function badResource(): BadResource {
  return new BadResource("Bad resource ID");
}

/** Deno's error when a file is closed under its `readable`/`writable` stream. */
function streamResourceClosed(err: unknown): unknown {
  if (err instanceof BadResource) {
    return new BadResource("The stream's underlying resource was closed or consumed");
  }
  return err;
}

function readAsync(fd: number, buf: Uint8Array, position: number | null): Promise<number> {
  return new Promise((resolve, reject) => {
    fs.read(fd, buf, 0, buf.byteLength, position, (err, n) => (err ? reject(err) : resolve(n)));
  });
}

function writeAsync(fd: number, buf: Uint8Array, position: number | null): Promise<number> {
  return new Promise((resolve, reject) => {
    fs.write(fd, buf, 0, buf.byteLength, position, (err, n) => (err ? reject(err) : resolve(n)));
  });
}

function fstatAsync(fd: number): Promise<fs.Stats> {
  return new Promise((resolve, reject) => fs.fstat(fd, (err, s) => (err ? reject(err) : resolve(s))));
}

function toBytes(p: unknown): Uint8Array {
  if (p instanceof Uint8Array) return p;
  if (ArrayBuffer.isView(p)) return new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
  throw new TypeError("expected typed ArrayBufferView");
}

export class FsFile implements Disposable {
  #fd: number;
  #closed = false;
  #cursor = 0;
  #append: boolean;
  /** `false` once a positioned call reported ESPIPE: use the kernel offset. */
  #seekable = true;
  #queue: Promise<unknown> = Promise.resolve();
  #readable: ReadableStream<Uint8Array> | undefined;
  #writable: WritableStream<Uint8Array> | undefined;
  /** The terminal stream `setRaw` toggles; reused so `setRaw(false)` restores the mode it saved. */
  #tty: tty.ReadStream | undefined;

  constructor(fd: number, key?: symbol, append = false) {
    if (key !== fsFileConstructorKey) {
      throw new TypeError(
        "'Deno.FsFile' cannot be constructed, use 'Deno.open()' or 'Deno.openSync()' instead",
      );
    }
    this.#fd = fd;
    this.#append = append;
    Object.defineProperty(this, kFd, { value: fd, enumerable: false });
  }

  #check(): number {
    if (this.#closed) throw badResource();
    return this.#fd;
  }

  /** Runs async operations on this file one at a time. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #position(): number | null {
    return this.#seekable ? this.#cursor : null;
  }

  #readSyncRaw(buf: Uint8Array): number {
    const fd = this.#check();
    try {
      return fs.readSync(fd, buf, 0, buf.byteLength, this.#position());
    } catch (err) {
      if ((err as { code?: string }).code === "ESPIPE" && this.#seekable) {
        this.#seekable = false;
        return fs.readSync(fd, buf, 0, buf.byteLength, null);
      }
      throw err;
    }
  }

  async #readRaw(buf: Uint8Array): Promise<number> {
    const fd = this.#check();
    try {
      return await readAsync(fd, buf, this.#position());
    } catch (err) {
      if ((err as { code?: string }).code === "ESPIPE" && this.#seekable) {
        this.#seekable = false;
        return await readAsync(fd, buf, null);
      }
      throw err;
    }
  }

  #afterWrite(n: number): void {
    if (!this.#seekable) return;
    if (this.#append) {
      try {
        this.#cursor = fs.fstatSync(this.#fd).size;
      } catch {
        this.#cursor += n;
      }
    } else {
      this.#cursor += n;
    }
  }

  // Deno's prototype order: write, writeSync, truncate, truncateSync, read,
  // readSync, seek, seekSync, stat, statSync, syncData, syncDataSync, close,
  // readable, writable, sync, syncSync, utime, utimeSync, isTerminal, setRaw.

  write(p: Uint8Array): Promise<number> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      const buf = toBytes(p);
      try {
        let n: number;
        try {
          n = await writeAsync(fd, buf, this.#append ? null : this.#position());
        } catch (err) {
          if ((err as { code?: string }).code === "ESPIPE" && this.#seekable) {
            this.#seekable = false;
            n = await writeAsync(fd, buf, null);
          } else throw err;
        }
        this.#afterWrite(n);
        return n;
      } catch (err) {
        throw mapError(err);
      }
    });
  }

  writeSync(p: Uint8Array): number {
    const fd = this.#check();
    const buf = toBytes(p);
    try {
      let n: number;
      try {
        n = fs.writeSync(fd, buf, 0, buf.byteLength, this.#append ? null : this.#position());
      } catch (err) {
        if ((err as { code?: string }).code === "ESPIPE" && this.#seekable) {
          this.#seekable = false;
          n = fs.writeSync(fd, buf, 0, buf.byteLength, null);
        } else throw err;
      }
      this.#afterWrite(n);
      return n;
    } catch (err) {
      throw mapError(err);
    }
  }

  truncate(len?: number): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.ftruncate(fd, coerceLen(len), (err) => (err ? reject(mapError(err)) : resolve()))
      );
    });
  }

  truncateSync(len?: number): void {
    const fd = this.#check();
    try {
      fs.ftruncateSync(fd, coerceLen(len));
    } catch (err) {
      throw mapError(err);
    }
  }

  read(p: Uint8Array): Promise<number | null> {
    return this.#enqueue(async () => {
      this.#check();
      const buf = toBytes(p);
      if (buf.byteLength === 0) return 0;
      try {
        const n = await this.#readRaw(buf);
        if (this.#seekable) this.#cursor += n;
        return n === 0 ? null : n;
      } catch (err) {
        throw mapError(err);
      }
    });
  }

  readSync(p: Uint8Array): number | null {
    this.#check();
    const buf = toBytes(p);
    if (buf.byteLength === 0) return 0;
    try {
      const n = this.#readSyncRaw(buf);
      if (this.#seekable) this.#cursor += n;
      return n === 0 ? null : n;
    } catch (err) {
      throw mapError(err);
    }
  }

  #seekTo(offset: number | bigint, whence: number, size: () => number): number {
    const off = Number(offset);
    let base: number;
    switch (whence) {
      case SeekMode.Start:
        base = 0;
        break;
      case SeekMode.Current:
        base = this.#cursor;
        break;
      case SeekMode.End:
        base = size();
        break;
      default:
        throw new TypeError(`Invalid seek mode: ${whence}`);
    }
    const target = base + off;
    if (!Number.isFinite(target) || target < 0) {
      const err = new TypeError("Invalid argument (os error 22)") as TypeError & { code?: string };
      err.code = "EINVAL";
      throw err;
    }
    this.#cursor = target;
    return target;
  }

  seek(offset: number | bigint, whence: SeekModeValue): Promise<number> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      let size = 0;
      if (whence === SeekMode.End) {
        try {
          size = (await fstatAsync(fd)).size;
        } catch (err) {
          throw mapError(err);
        }
      }
      return this.#seekTo(offset, whence, () => size);
    });
  }

  seekSync(offset: number | bigint, whence: SeekModeValue): number {
    const fd = this.#check();
    return this.#seekTo(offset, whence, () => {
      try {
        return fs.fstatSync(fd).size;
      } catch (err) {
        throw mapError(err);
      }
    });
  }

  stat(): Promise<FileInfo> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      try {
        return toFileInfo(await fstatAsync(fd));
      } catch (err) {
        throw mapError(err);
      }
    });
  }

  statSync(): FileInfo {
    const fd = this.#check();
    try {
      return toFileInfo(fs.fstatSync(fd));
    } catch (err) {
      throw mapError(err);
    }
  }

  syncData(): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.fdatasync(fd, (err) => (err ? reject(mapError(err)) : resolve()))
      );
    });
  }

  syncDataSync(): void {
    const fd = this.#check();
    try {
      fs.fdatasyncSync(fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  close(): void {
    const fd = this.#check();
    this.#closed = true;
    try {
      fs.closeSync(fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  get readable(): ReadableStream<Uint8Array> {
    if (this.#readable === undefined) {
      this.#readable = this.#isPipeLike() ? this.#pipeReadable() : this.#fileReadable();
    }
    return this.#readable;
  }

  /** FIFOs and sockets: a blocking `read(2)` in the threadpool could not be cancelled. */
  #isPipeLike(): boolean {
    try {
      const st = fs.fstatSync(this.#check());
      return st.isFIFO() || st.isSocket();
    } catch {
      return false;
    }
  }

  /** Reads through Bun's event-loop reader, which cancellation stops (upstream readableStreamCancelOnFifo). */
  #pipeReadable(): ReadableStream<Uint8Array> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const getReader = () =>
      (reader ??= Bun.file(this.#fd).stream().getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>);
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          if (this.#closed) throw badResource();
          const { done, value } = await getReader().read();
          if (done) {
            this.#tryClose();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          this.#tryClose();
          controller.error(streamResourceClosed(err));
        }
      },
      cancel: async (reason) => {
        await getReader().cancel(reason).catch(() => {});
        this.#tryClose();
      },
    });
  }

  #fileReadable(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      type: "bytes",
      autoAllocateChunkSize: READ_CHUNK,
      pull: async (controller) => {
        const req = controller.byobRequest;
        const view = req?.view
          ? new Uint8Array(req.view.buffer, req.view.byteOffset, req.view.byteLength)
          : new Uint8Array(READ_CHUNK);
        try {
          const n = await this.read(view);
          if (n === null || n === 0) {
            this.#tryClose();
            controller.close();
            req?.respond(0);
            return;
          }
          if (req) req.respond(n);
          else controller.enqueue(view.subarray(0, n));
        } catch (err) {
          this.#tryClose();
          controller.error(streamResourceClosed(err));
        }
      },
      cancel: () => {
        this.#tryClose();
      },
    });
  }

  get writable(): WritableStream<Uint8Array> {
    if (this.#writable === undefined) {
      this.#writable = new WritableStream<Uint8Array>({
        write: async (chunk) => {
          const buf = toBytes(chunk);
          let off = 0;
          try {
            while (off < buf.byteLength) {
              off += await this.write(buf.subarray(off));
            }
          } catch (err) {
            throw streamResourceClosed(err);
          }
        },
        close: () => {
          this.#tryClose();
        },
        abort: () => {
          this.#tryClose();
        },
      });
    }
    return this.#writable;
  }

  sync(): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) => fs.fsync(fd, (err) => (err ? reject(mapError(err)) : resolve())));
    });
  }

  syncSync(): void {
    const fd = this.#check();
    try {
      fs.fsyncSync(fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  utime(atime: number | Date, mtime: number | Date): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.futimes(fd, toSeconds(atime), toSeconds(mtime), (err) => (err ? reject(mapError(err)) : resolve()))
      );
    });
  }

  utimeSync(atime: number | Date, mtime: number | Date): void {
    const fd = this.#check();
    try {
      fs.futimesSync(fd, toSeconds(atime), toSeconds(mtime));
    } catch (err) {
      throw mapError(err);
    }
  }

  isTerminal(): boolean {
    const fd = this.#check();
    return tty.isatty(fd);
  }

  setRaw(mode: boolean, _options?: { cbreak?: boolean }): void {
    const fd = this.#check();
    if (!tty.isatty(fd)) {
      throw mapError(Object.assign(new Error("ENOTTY"), { code: "ENOTTY" }));
    }
    // A fresh tty.ReadStream starts in normal mode, so `setRawMode(false)` on
    // a new one is a no-op and would leave the terminal raw. The stream uses
    // `fd` itself (destroy() would close it), so it is never destroyed here.
    this.#tty ??= new tty.ReadStream(fd);
    this.#tty.setRawMode(!!mode);
  }

  #tryClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      fs.closeSync(this.#fd);
    } catch {
      // ignore
    }
  }

  [Symbol.dispose](): void {
    this.#tryClose();
  }
}

/** Deno's `checkOpenOptions`. */
function checkOpenOptions(options: OpenOptions): void {
  if (Object.values(options).filter((v) => v === true).length === 0) {
    throw new Error("'options' requires at least one option to be true");
  }
  if (options.truncate && !options.write) {
    throw new Error("'truncate' option requires 'write' to be true");
  }
  if ((options.create || options.createNew) && !(options.write || options.append)) {
    throw new Error("'create' or 'createNew' options require 'write' or 'append' to be true");
  }
}

/**
 * Rust's `OpenOptions` refuses `append` with `truncate` (unless `createNew`)
 * before opening; O_APPEND|O_TRUNC would otherwise truncate the file.
 */
function checkAppendTruncate(o: OpenOptions, path: string): void {
  if (o.append && o.truncate && !o.createNew) {
    const err = new TypeError(
      `creating or truncating a file requires write or append access: open '${path}'`,
    ) as TypeError & { code?: string };
    err.code = "EINVAL";
    throw err;
  }
}

function resolveOptions(options: OpenOptions | undefined): OpenOptions {
  if (options) {
    checkOpenOptions(options);
    return options;
  }
  return { read: true };
}

export function openSync(path: string | URL, options?: OpenOptions): FsFile {
  const o = resolveOptions(options);
  const p = toPath(path, "open");
  checkAppendTruncate(o, p);
  let fd: number;
  try {
    fd = fs.openSync(p, openFlags(o), o.mode ?? 0o666);
  } catch (err) {
    throw mapError(err, "open", p);
  }
  return new FsFile(fd, fsFileConstructorKey, !!o.append);
}

export async function open(path: string | URL, options?: OpenOptions): Promise<FsFile> {
  const o = resolveOptions(options);
  const p = toPath(path, "open");
  checkAppendTruncate(o, p);
  const fd = await new Promise<number>((resolve, reject) =>
    fs.open(p, openFlags(o), o.mode ?? 0o666, (err, fd) => (err ? reject(mapError(err, "open", p)) : resolve(fd)))
  );
  return new FsFile(fd, fsFileConstructorKey, !!o.append);
}

const CREATE_OPTIONS: OpenOptions = { read: true, write: true, truncate: true, create: true };

export function createSync(path: string | URL): FsFile {
  return openSync(path, CREATE_OPTIONS);
}

export function create(path: string | URL): Promise<FsFile> {
  return open(path, CREATE_OPTIONS);
}

/** Wraps an already-open descriptor (internal: stdio, subprocess pipes). */
export function fsFileFromFd(fd: number, append = false): FsFile {
  return new FsFile(fd, fsFileConstructorKey, append);
}

