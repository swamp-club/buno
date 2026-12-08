/**
 * `Deno.FsFile`, `Deno.SeekMode`, `open*`, `create*`,
 * advisory locks included (src/fs/lock.ts).
 *
 * node:fs has no `lseek`, so each file keeps its own cursor and passes
 * explicit positions to `fs.read`/`fs.write`; `SeekMode.End` uses `fstat`;
 * in append mode the cursor moves to the end after each write. Files that
 * cannot be positioned (pipes, FIFOs, terminals) fall back to the kernel
 * offset (`position: null`) the first time a positioned call reports
 * `ESPIPE`.
 *
 * Ordering: async operations run one at a time, in call order, starting in a
 * microtask. A sync call made while async operations are queued and none
 * has started yet first runs those synchronously (regular files only: on a
 * pipe that could block indefinitely). An async read or write reserves its
 * byte range when it starts (a read only up to the end of a regular file),
 * so a sync call made while it is in flight continues after it; operations
 * still queued behind an in-flight one run after the sync call, as in Deno,
 * because they cannot overtake it. Deno instead races sync calls against
 * its threadpool (measured on 2.9.8: `write(); writeSync()` lands either way
 * round); program order is always one of its outcomes except with two or
 * more async calls pending, where Deno's sync call always beats the second.
 * In append mode nothing is reserved: O_APPEND places each write. `close()`
 * lets queued and in-flight non-read operations finish in order (the
 * descriptor closes after the last of them) and rejects reads with
 * `Interrupted: operation canceled`, as Deno does; a read in flight on a
 * pipe is rejected at once, since it may never return.
 *
 * Measured on Deno 2.9.8: `read` returns `null` at EOF and `0` for an empty
 * buffer; seeking before the start throws `TypeError`; a second `close()`
 * and any use after close throw `BadResource`; opening with no access flag
 * set throws `Error`; taking `readable`/`writable` hands the file to the
 * stream, which closes it at the end.
 */

import * as fs from "node:fs";
import type { ReadStream } from "node:tty";
import { BadResource, Interrupted, mapError, notATerminal } from "../errors.ts";
import * as locks from "./lock.ts";
import { openFd, openFdSync, openFlags, type OpenOptions, toPath, toSeconds } from "./_util.ts";
import { coerceLen, type FileInfo, toFileInfo } from "./metadata.ts";

// node:tty loads on first use, not at startup (see src/stdio.ts).
type Tty = typeof import("node:tty");
let ttyModule: Tty | undefined;
const tty = (): Tty => (ttyModule ??= require("node:tty") as Tty);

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

/**
 * Deno's error for seeking before the start: EINVAL on Unix; on Windows
 * `SetFilePointerEx` fails with ERROR_NEGATIVE_SEEK, which Rust leaves
 * uncategorized (a plain `Error`) and libuv's table names EINVAL.
 */
function negativeSeek(): Error {
  const err: Error & { code?: string } = process.platform === "win32"
    ? new Error("An attempt was made to move the file pointer before the beginning of the file. (os error 131)")
    : new TypeError("Invalid argument (os error 22)");
  err.code = "EINVAL";
  return err;
}

function canceled(): Interrupted {
  return new Interrupted("operation canceled");
}

function isEspipe(err: unknown): boolean {
  return (err as { code?: string }).code === "ESPIPE";
}

/**
 * Maps a read, write, or truncate failure. On Windows a descriptor opened
 * without that access fails with ERROR_ACCESS_DENIED, which Deno reports as
 * `PermissionDenied` ("Access is denied. (os error 5)", code EPERM from
 * libuv's error table). Bun reports it as EPERM from async calls but EBADF
 * from sync ones. buno rejects use after close itself, so EBADF here can only
 * mean the missing access.
 */
function mapAccessError(err: unknown): unknown {
  if (process.platform === "win32" && (err as { code?: string } | null)?.code === "EBADF") {
    return mapError(Object.assign(new Error("EPERM"), { code: "EPERM" }));
  }
  return mapError(err);
}

interface PendingOp {
  runAsync: () => Promise<unknown>;
  runSync: () => unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  isRead: boolean;
  /** Queued before `close()`: still runs (a read is canceled in its turn). */
  admitted?: boolean;
  /**
   * May wait indefinitely (a blocking `lock()`): never run through `runSync`,
   * which would block the thread, possibly on a lock this process holds.
   */
  blocking?: boolean;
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
  /** Whether `lseek(2)` would work on the descriptor; found on the first seek. */
  #lseekable: boolean | undefined;
  /** Async operations not started yet, in call order. */
  #pending: PendingOp[] = [];
  /** The async operation running now (at most one). */
  #inflight: PendingOp | undefined;
  /**
   * A pipe read `close()` rejected while its `read(2)` was still blocked. The
   * descriptor stays open until that call returns: closing it under a
   * blocked read waits for the read on macOS, and Deno too keeps the
   * descriptor until its blocking read lets go of it.
   */
  #abandoned: PendingOp | undefined;
  #pumpScheduled = false;
  /** Set by `close()` while operations admitted before it remain; the last one closes the descriptor. */
  #closeDeferred = false;
  /** True while an admitted operation starts, so `#check()` lets it past `close()`. */
  #admit = false;
  /** Whether the descriptor is a regular file; computed on first need. */
  #regular: boolean | undefined;
  #readable: ReadableStream<Uint8Array> | undefined;
  #writable: WritableStream<Uint8Array> | undefined;
  /** The terminal stream `setRaw` toggles; reused so `setRaw(false)` restores the mode it saved. */
  #tty: ReadStream | undefined;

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
    if (this.#closed && !this.#admit) throw badResource();
    return this.#fd;
  }

  /** Queues an async operation; `runSync` is used if a sync call drains the queue first. */
  #enqueue<T>(runAsync: () => Promise<T>, runSync: () => T, isRead = false, blocking = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#pending.push({ runAsync, runSync, resolve: resolve as (v: unknown) => void, reject, isRead, blocking });
      this.#schedulePump();
    });
  }

  #schedulePump(): void {
    if (this.#inflight || this.#pumpScheduled || this.#pending.length === 0) return;
    this.#pumpScheduled = true;
    queueMicrotask(() => {
      this.#pumpScheduled = false;
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#inflight) return;
    const op = this.#pending.shift();
    if (!op) return;
    this.#inflight = op;
    let run: Promise<unknown>;
    // Async operations call #check() before their first await.
    this.#admit = op.admitted === true;
    try {
      run = op.runAsync();
    } catch (err) {
      run = Promise.reject(err);
    } finally {
      this.#admit = false;
    }
    // Finish before settling, so the caller's continuation sees the next
    // operation started (or the descriptor closed), not a stale in-flight one.
    run.then(
      (value) => {
        this.#finish(op);
        op.resolve(value);
      },
      (err) => {
        this.#finish(op);
        op.reject(err);
      },
    );
  }

  /** Ends the in-flight operation: closes a deferred descriptor once no admitted operation is left, then starts the next. */
  #finish(op: PendingOp): void {
    if (this.#abandoned === op) {
      // The blocked read of a pipe read that close() already canceled returned.
      this.#abandoned = undefined;
      this.#closeIfSettled();
      return;
    }
    if (this.#inflight !== op) return;
    this.#inflight = undefined;
    this.#closeIfSettled();
    this.#pump();
  }

  /** Closes a deferred descriptor once nothing admitted before `close()` is left running or queued. */
  #closeIfSettled(): void {
    if (!this.#closeDeferred || this.#inflight || this.#abandoned || this.#pending[0]?.admitted) return;
    this.#closeDeferred = false;
    this.#closeFd();
  }

  /**
   * Runs queued async operations now, in order, up to the first blocking one
   * (a `lock()`): it and those behind it stay queued for `#pump`.
   */
  #drain(): void {
    while (this.#pending.length > 0 && !this.#pending[0]!.blocking) {
      const op = this.#pending.shift()!;
      try {
        op.resolve(op.runSync());
      } catch (err) {
        op.reject(err);
      }
    }
  }

  /**
   * Before a sync call: completes queued async operations on a regular file.
   * Not while one is in flight: those queued behind it must not overtake it.
   */
  #settle(): void {
    if (this.#pending.length > 0 && !this.#inflight && !this.#closed && this.#isRegularFile()) this.#drain();
  }

  #position(): number | null {
    return this.#seekable ? this.#cursor : null;
  }

  /** Claims `len` bytes at the cursor for an async read or write; `null` if unpositioned. */
  #reserve(len: number): number | null {
    if (!this.#seekable) return null;
    const at = this.#cursor;
    this.#cursor = at + len;
    return at;
  }

  /** Gives back the unused part of a reservation, unless another call has moved the cursor since. */
  #release(at: number | null, len: number, used: number): void {
    if (at !== null && this.#seekable && this.#cursor === at + len) this.#cursor = at + used;
  }

  /**
   * How much an async read at the cursor reserves: on a regular file no more
   * than remains before the end, so a sync write made while it is in flight
   * lands where the read stops rather than past the end (leaving a hole).
   */
  #readReservation(fd: number, len: number): number {
    if (!this.#seekable || !this.#isRegularFile()) return len;
    try {
      return Math.max(0, Math.min(len, fs.fstatSync(fd).size - this.#cursor));
    } catch {
      return len;
    }
  }

  #readSyncRaw(buf: Uint8Array): number {
    const fd = this.#check();
    try {
      return fs.readSync(fd, buf, 0, buf.byteLength, this.#position());
    } catch (err) {
      if (isEspipe(err) && this.#seekable) {
        this.#seekable = false;
        return fs.readSync(fd, buf, 0, buf.byteLength, null);
      }
      throw err;
    }
  }

  #afterWrite(n: number): void {
    if (!this.#seekable) return;
    if (this.#append) {
      this.#appendCursor(n);
    } else {
      this.#cursor += n;
    }
  }

  #appendCursor(n: number): void {
    try {
      this.#cursor = fs.fstatSync(this.#fd).size;
    } catch {
      this.#cursor += n;
    }
  }

  #writeSyncOp(p: Uint8Array): number {
    const fd = this.#check();
    const buf = toBytes(p);
    try {
      let n: number;
      try {
        n = fs.writeSync(fd, buf, 0, buf.byteLength, this.#append ? null : this.#position());
      } catch (err) {
        if (isEspipe(err) && this.#seekable) {
          this.#seekable = false;
          n = fs.writeSync(fd, buf, 0, buf.byteLength, null);
        } else throw err;
      }
      this.#afterWrite(n);
      return n;
    } catch (err) {
      throw mapAccessError(err);
    }
  }

  async #writeAsyncOp(p: Uint8Array): Promise<number> {
    const fd = this.#check();
    const buf = toBytes(p);
    const len = buf.byteLength;
    // O_APPEND ignores the position; the cursor follows the end afterwards.
    const at = this.#append ? null : this.#reserve(len);
    let n = 0;
    try {
      try {
        n = await writeAsync(fd, buf, at);
      } catch (err) {
        if (isEspipe(err) && at !== null) {
          this.#seekable = false;
          n = await writeAsync(fd, buf, null);
        } else throw err;
      }
    } catch (err) {
      throw mapAccessError(err);
    } finally {
      this.#release(at, len, n);
    }
    if (this.#append && this.#seekable) this.#appendCursor(n);
    return n;
  }

  #truncateSyncOp(len?: number): void {
    const fd = this.#check();
    try {
      fs.ftruncateSync(fd, coerceLen(len));
    } catch (err) {
      throw mapAccessError(err);
    }
  }

  #readSyncOp(p: Uint8Array): number | null {
    this.#check();
    const buf = toBytes(p);
    if (buf.byteLength === 0) return 0;
    try {
      const n = this.#readSyncRaw(buf);
      if (this.#seekable) this.#cursor += n;
      return n === 0 ? null : n;
    } catch (err) {
      throw mapAccessError(err);
    }
  }

  async #readAsyncOp(p: Uint8Array): Promise<number | null> {
    const fd = this.#check();
    const buf = toBytes(p);
    if (buf.byteLength === 0) return 0;
    const len = this.#readReservation(fd, buf.byteLength);
    const at = this.#reserve(len);
    let n = 0;
    try {
      try {
        n = await readAsync(fd, buf, at);
      } catch (err) {
        if (isEspipe(err) && at !== null) {
          this.#seekable = false;
          n = await readAsync(fd, buf, null);
        } else throw err;
      }
    } catch (err) {
      // close() during the read: Deno cancels it.
      if (this.#closed) throw canceled();
      throw mapAccessError(err);
    } finally {
      this.#release(at, len, n);
    }
    if (this.#closed) throw canceled();
    return n === 0 ? null : n;
  }

  #seekSyncOp(offset: number | bigint, whence: SeekModeValue): number {
    const fd = this.#check();
    return this.#seekTo(fd, offset, whence, () => {
      try {
        return fs.fstatSync(fd).size;
      } catch (err) {
        throw mapError(err);
      }
    });
  }

  #statSyncOp(fromAsync = false): FileInfo {
    const fd = this.#check();
    try {
      return toFileInfo(fs.fstatSync(fd), fromAsync);
    } catch (err) {
      throw mapError(err);
    }
  }

  #syncDataSyncOp(): void {
    const fd = this.#check();
    try {
      fs.fdatasyncSync(fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  #syncSyncOp(): void {
    const fd = this.#check();
    try {
      fs.fsyncSync(fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  #utimeSyncOp(atime: number | Date, mtime: number | Date): void {
    const fd = this.#check();
    try {
      fs.futimesSync(fd, toSeconds(atime), toSeconds(mtime));
    } catch (err) {
      throw mapError(err);
    }
  }

  // Deno's prototype order: write, writeSync, truncate, truncateSync, read,
  // readSync, seek, seekSync, stat, statSync, syncData, syncDataSync, close,
  // readable, writable, sync, syncSync, utime, utimeSync, isTerminal, setRaw.

  write(p: Uint8Array): Promise<number> {
    return this.#enqueue(() => this.#writeAsyncOp(p), () => this.#writeSyncOp(p));
  }

  writeSync(p: Uint8Array): number {
    this.#settle();
    return this.#writeSyncOp(p);
  }

  truncate(len?: number): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.ftruncate(fd, coerceLen(len), (err) => (err ? reject(mapAccessError(err)) : resolve()))
      );
    }, () => this.#truncateSyncOp(len));
  }

  truncateSync(len?: number): void {
    this.#settle();
    this.#truncateSyncOp(len);
  }

  read(p: Uint8Array): Promise<number | null> {
    return this.#enqueue(() => this.#readAsyncOp(p), () => this.#readSyncOp(p), true);
  }

  readSync(p: Uint8Array): number | null {
    this.#settle();
    return this.#readSyncOp(p);
  }

  /**
   * The cursor is emulated, so a seek never reaches `lseek(2)`, which fails
   * with ESPIPE ("Illegal seek") on a pipe, a socket or a terminal.
   */
  #checkSeekable(fd: number): void {
    if (this.#lseekable === undefined) {
      let seekable = this.#seekable;
      let regular = false;
      try {
        const st = fs.fstatSync(fd);
        if (st.isFIFO() || st.isSocket()) seekable = false;
        regular = st.isFile();
      } catch {
        // An fstat failure is not a seek failure.
      }
      // A regular file is never a terminal, so seeking one does not load node:tty.
      this.#lseekable = seekable && (regular || !tty().isatty(fd));
    }
    if (!this.#lseekable || !this.#seekable) {
      throw mapError(Object.assign(new Error("ESPIPE: illegal seek, lseek"), { code: "ESPIPE", syscall: "lseek" }));
    }
  }

  #seekTo(fd: number, offset: number | bigint, whence: number, size: () => number): number {
    if (whence !== SeekMode.Start && whence !== SeekMode.Current && whence !== SeekMode.End) {
      throw new TypeError(`Invalid seek mode: ${whence}`);
    }
    this.#checkSeekable(fd);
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
    if (!Number.isFinite(target) || target < 0) throw negativeSeek();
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
      return this.#seekTo(fd, offset, whence, () => size);
    }, () => this.#seekSyncOp(offset, whence));
  }

  seekSync(offset: number | bigint, whence: SeekModeValue): number {
    this.#settle();
    return this.#seekSyncOp(offset, whence);
  }

  stat(): Promise<FileInfo> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      try {
        return toFileInfo(await fstatAsync(fd), true);
      } catch (err) {
        throw mapError(err);
      }
    }, () => this.#statSyncOp(true));
  }

  statSync(): FileInfo {
    this.#settle();
    return this.#statSyncOp();
  }

  syncData(): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.fdatasync(fd, (err) => (err ? reject(mapError(err)) : resolve()))
      );
    }, () => this.#syncDataSyncOp());
  }

  syncDataSync(): void {
    this.#settle();
    this.#syncDataSyncOp();
  }

  close(): void {
    this.#check();
    this.#shutdown();
    if (this.#closeDeferred) return;
    try {
      fs.closeSync(this.#fd);
    } catch (err) {
      throw mapError(err);
    }
  }

  /**
   * Marks the file closed. Queued operations stay admitted and run in order
   * (queued reads reject with `Interrupted` in their turn): synchronously
   * now on a regular file with nothing in flight, otherwise after the
   * in-flight one, with the descriptor kept open (`#closeDeferred`) until
   * the last has settled. A read in flight on a regular file finishes
   * quickly and is then canceled; one on a pipe may wait indefinitely (a
   * blocked `read(2)` is not woken by closing), so it is rejected at once and
   * the descriptor closes when its `read(2)` returns (`#abandoned`).
   */
  #shutdown(): void {
    for (const op of this.#pending) {
      op.admitted = true;
      if (op.isRead) {
        op.runAsync = () => Promise.reject(canceled());
        op.runSync = () => {
          throw canceled();
        };
      }
    }
    const inflight = this.#inflight;
    if (inflight?.isRead && !this.#isRegularFile()) {
      this.#inflight = undefined;
      this.#abandoned = inflight;
      inflight.reject(canceled());
    }
    if (!this.#inflight && this.#pending.length > 0 && this.#isRegularFile()) this.#drain();
    this.#closed = true;
    if (this.#inflight || this.#abandoned || this.#pending.length > 0) {
      this.#closeDeferred = true;
      this.#schedulePump();
    }
  }

  #isRegularFile(): boolean {
    if (this.#regular === undefined) {
      try {
        this.#regular = fs.fstatSync(this.#fd).isFile();
      } catch {
        this.#regular = false;
      }
    }
    return this.#regular;
  }

  #closeFd(): void {
    try {
      fs.closeSync(this.#fd);
    } catch {
      // ignore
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
    }, () => this.#syncSyncOp());
  }

  syncSync(): void {
    this.#settle();
    this.#syncSyncOp();
  }

  utime(atime: number | Date, mtime: number | Date): Promise<void> {
    return this.#enqueue(async () => {
      const fd = this.#check();
      await new Promise<void>((resolve, reject) =>
        fs.futimes(fd, toSeconds(atime), toSeconds(mtime), (err) => (err ? reject(mapError(err)) : resolve()))
      );
    }, () => this.#utimeSyncOp(atime, mtime));
  }

  utimeSync(atime: number | Date, mtime: number | Date): void {
    this.#settle();
    this.#utimeSyncOp(atime, mtime);
  }

  isTerminal(): boolean {
    const fd = this.#check();
    return tty().isatty(fd);
  }

  setRaw(mode: boolean, _options?: { cbreak?: boolean }): void {
    const fd = this.#check();
    if (!tty().isatty(fd)) {
      throw notATerminal();
    }
    // A fresh tty.ReadStream starts in normal mode, so `setRawMode(false)` on
    // a new one is a no-op and would leave the terminal raw. The stream uses
    // `fd` itself (destroy() would close it), so it is never destroyed here.
    this.#tty ??= new (tty().ReadStream)(fd);
    this.#tty.setRawMode(!!mode);
  }

  // Advisory whole-file locks (src/fs/lock.ts). `exclusive` defaults to a
  // shared lock, as in Deno. The async forms queue behind earlier async
  // operations and hold back later ones while they wait, as Deno's do
  // (measured: a `stat()` queued behind a blocked `lock()` resolves after it).

  lockSync(exclusive = false): void {
    this.#settle();
    locks.lockSync(this.#check(), !!exclusive);
  }

  lock(exclusive = false): Promise<void> {
    return this.#enqueue(
      () => locks.lock(this.#check(), !!exclusive),
      () => locks.lockSync(this.#check(), !!exclusive),
      false,
      true,
    );
  }

  tryLockSync(exclusive = false): boolean {
    this.#settle();
    return locks.tryLockSync(this.#check(), !!exclusive);
  }

  tryLock(exclusive = false): Promise<boolean> {
    return this.#enqueue(
      async () => locks.tryLockSync(this.#check(), !!exclusive),
      () => locks.tryLockSync(this.#check(), !!exclusive),
    );
  }

  unlockSync(): void {
    this.#settle();
    locks.unlockSync(this.#check());
  }

  unlock(): Promise<void> {
    return this.#enqueue(async () => locks.unlockSync(this.#check()), () => locks.unlockSync(this.#check()));
  }

  #tryClose(): void {
    if (this.#closed) return;
    this.#shutdown();
    if (!this.#closeDeferred) this.#closeFd();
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
    fd = openFdSync(p, openFlags(o), o.mode ?? 0o666);
  } catch (err) {
    throw mapError(err, "open", p);
  }
  return new FsFile(fd, fsFileConstructorKey, !!o.append);
}

export async function open(path: string | URL, options?: OpenOptions): Promise<FsFile> {
  const o = resolveOptions(options);
  const p = toPath(path, "open");
  checkAppendTruncate(o, p);
  let fd: number;
  try {
    fd = await openFd(p, openFlags(o), o.mode ?? 0o666);
  } catch (err) {
    throw mapError(err, "open", p);
  }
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

