/**
 * `Deno.stdin`, `Deno.stdout`, `Deno.stderr`, `Deno.consoleSize()`, and the
 * legacy `Deno.isatty(rid)`.
 *
 * Measured on Deno 2.9.8: the three objects are instances of `Stdin` /
 * `Stdout` / `Stderr` classes (not `FsFile`) whose methods live on the
 * prototype, so assigning `Deno.stdout.write = …` shadows them per instance
 * (Swamp's tests do). `rid` is 0/1/2. `readable`/`writable` are created on
 * first access, so loading the polyfill never puts stdin into flowing mode.
 * `consoleSize()` tries stdin, stdout, stderr in that order and throws a
 * plain `Error` when none is a terminal.
 */

import * as fs from "node:fs";
import { BadResource, mapError, notATerminal } from "./errors.ts";

// node:tty loads on first use, not at startup: alone it costs about 6 ms and
// pulls in most of node:net (measured on Bun 1.4.5, Linux x64 and macOS
// arm64; scripts/bench-startup.ts keeps it out of the startup graph).
type Tty = typeof import("node:tty");
let ttyModule: Tty | undefined;
// A literal global `require()` so `bun build` (and `--compile`) bundles it.
const tty = (): Tty => (ttyModule ??= require("node:tty") as Tty);

const READ_CHUNK = 64 * 1024;

function badResource(): BadResource {
  return new BadResource("Bad resource ID");
}

function toBytes(p: unknown): Uint8Array {
  if (p instanceof Uint8Array) return p;
  if (ArrayBuffer.isView(p)) return new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
  throw new TypeError("expected typed ArrayBufferView");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** One `read(2)` on fd, retrying while a non-blocking descriptor has no data. */
function readFdSync(fd: number, buf: Uint8Array): number {
  for (;;) {
    try {
      return fs.readSync(fd, buf, 0, buf.byteLength, null);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        sleepSync(1);
        continue;
      }
      if (code === "EOF") return 0;
      throw mapError(err);
    }
  }
}

function readFd(fd: number, buf: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = () =>
      fs.read(fd, buf, 0, buf.byteLength, null, (err, n) => {
        if (!err) return resolve(n);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EAGAIN" || code === "EWOULDBLOCK") return setTimeout(attempt, 5);
        if (code === "EOF") return resolve(0);
        reject(mapError(err));
      });
    attempt();
  });
}

/** One `write(2)` on fd (Deno's `core.writeSync`), retrying on EAGAIN. */
function writeFdSync(fd: number, buf: Uint8Array): number {
  for (;;) {
    try {
      return fs.writeSync(fd, buf, 0, buf.byteLength);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        sleepSync(1);
        continue;
      }
      throw mapError(err);
    }
  }
}

function writeFd(fd: number, buf: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = () =>
      fs.write(fd, buf, 0, buf.byteLength, null, (err, n) => {
        if (!err) return resolve(n);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EAGAIN" || code === "EWOULDBLOCK") return setTimeout(attempt, 1);
        reject(mapError(err));
      });
    attempt();
  });
}

function isTerminalFd(fd: number): boolean {
  try {
    return tty().isatty(fd);
  } catch {
    return false;
  }
}

export class Stdin {
  #rid = 0;
  #closed = false;
  #readable: ReadableStream<Uint8Array> | undefined;

  get rid(): number {
    return this.#rid;
  }

  async read(p: Uint8Array): Promise<number | null> {
    const buf = toBytes(p);
    if (buf.byteLength === 0) return 0;
    if (this.#closed) throw badResource();
    const n = await readFd(this.#rid, buf);
    return n === 0 ? null : n;
  }

  readSync(p: Uint8Array): number | null {
    const buf = toBytes(p);
    if (buf.byteLength === 0) return 0;
    if (this.#closed) throw badResource();
    const n = readFdSync(this.#rid, buf);
    return n === 0 ? null : n;
  }

  close(): void {
    // Deno's `core.tryClose`: closing stdin twice is not an error. The
    // descriptor stays open (see StdWriter.close).
    this.#closed = true;
  }

  get readable(): ReadableStream<Uint8Array> {
    if (this.#readable === undefined) {
      this.#readable = new ReadableStream<Uint8Array>({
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
              controller.close();
              req?.respond(0);
              return;
            }
            if (req) req.respond(n);
            else controller.enqueue(view.subarray(0, n));
          } catch (err) {
            controller.error(err);
          }
        },
      });
    }
    return this.#readable;
  }

  setRaw(mode: boolean, _options?: { cbreak?: boolean }): void {
    if (!isTerminalFd(this.#rid)) {
      throw notATerminal();
    }
    const stdin = process.stdin as unknown as { setRawMode?: (m: boolean) => void };
    if (typeof stdin.setRawMode !== "function") {
      throw notATerminal();
    }
    stdin.setRawMode(!!mode);
  }

  isTerminal(): boolean {
    return isTerminalFd(this.#rid);
  }
}

/**
 * Console methods that print to each stream, from Deno 2.9.8: once
 * `Deno.stdout` / `Deno.stderr` is closed, they throw BadResource. `group` and
 * `groupCollapsed` print only with a label, `assert` only on failure.
 * Not covered: Deno's label warnings (`timeEnd` / `countReset` of an unknown
 * label throw only when stderr is closed); Bun's console keeps the labels.
 */
const CONSOLE_METHODS: Record<1 | 2, Record<string, (args: unknown[]) => boolean>> = {
  1: {
    log: () => true,
    info: () => true,
    debug: () => true,
    dir: () => true,
    dirxml: () => true,
    table: () => true,
    count: () => true,
    timeLog: () => true,
    timeEnd: () => true,
    group: (args) => args.length > 0,
    groupCollapsed: (args) => args.length > 0,
  },
  2: {
    error: () => true,
    warn: () => true,
    trace: () => true,
    assert: (args) => !args[0],
  },
};

/**
 * Makes the console methods that print to fd 1 or 2 throw BadResource, as
 * Deno's do once that stream is closed. Bun's console writes to the
 * descriptor directly, so without this it would keep printing.
 */
function closeConsoleStream(rid: number): void {
  const methods = CONSOLE_METHODS[rid as 1 | 2];
  if (!methods) return;
  const target = console as unknown as Record<string, unknown>;
  for (const [name, prints] of Object.entries(methods)) {
    const original = target[name];
    if (typeof original !== "function") continue;
    const wrapped = {
      [name](this: unknown, ...args: unknown[]): unknown {
        if (prints(args)) throw badResource();
        return Reflect.apply(original, this, args);
      },
    }[name]!;
    const desc = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, {
      value: wrapped,
      writable: desc?.writable ?? true,
      enumerable: desc?.enumerable ?? true,
      configurable: true,
    });
  }
}

class StdWriter {
  #rid: number;
  #closed = false;
  #writable: WritableStream<Uint8Array> | undefined;

  constructor(rid: number) {
    this.#rid = rid;
  }

  get rid(): number {
    return this.#rid;
  }

  write(p: Uint8Array): Promise<number> {
    let buf: Uint8Array;
    try {
      buf = toBytes(p);
    } catch (err) {
      // Deno's write is an async op: invalid input rejects.
      return Promise.reject(err);
    }
    if (this.#closed) return Promise.reject(badResource());
    if (buf.byteLength === 0) return Promise.resolve(0);
    return writeFd(this.#rid, buf);
  }

  writeSync(p: Uint8Array): number {
    const buf = toBytes(p);
    if (this.#closed) throw badResource();
    if (buf.byteLength === 0) return 0;
    return writeFdSync(this.#rid, buf);
  }

  close(): void {
    if (this.#closed) throw badResource();
    // Only the resource is closed, as in Deno (fds 0-2 stay open until exit,
    // so a pipe reader sees EOF only then). Closing the OS descriptor would
    // let the next open() reuse fd 1/2, and Bun's console.log would then
    // write into that file. Console output to the stream throws instead.
    this.#closed = true;
    closeConsoleStream(this.#rid);
  }

  get writable(): WritableStream<Uint8Array> {
    if (this.#writable === undefined) {
      // Closing or aborting the stream closes the resource, as Deno's
      // `writableStreamForRid` does (later writes and console output throw).
      const closeResource = () => {
        if (!this.#closed) this.close();
      };
      this.#writable = new WritableStream<Uint8Array>({
        write: async (chunk) => {
          const buf = toBytes(chunk);
          let off = 0;
          while (off < buf.byteLength) off += await this.write(buf.subarray(off));
        },
        close: closeResource,
        abort: closeResource,
      });
    }
    return this.#writable;
  }

  isTerminal(): boolean {
    return isTerminalFd(this.#rid);
  }
}

export class Stdout extends StdWriter {
  constructor() {
    super(1);
  }
}

export class Stderr extends StdWriter {
  constructor() {
    super(2);
  }
}

// Deno defines Stdout and Stderr as separate classes, each with its own
// methods, so `Object.hasOwn(Deno.stdout.constructor.prototype, "write")` is
// true. The methods are shared here and copied onto both prototypes; the
// instances keep StdWriter's private fields because the constructors still
// run through `super()`.
for (const C of [Stdout, Stderr]) {
  for (const key of Reflect.ownKeys(StdWriter.prototype)) {
    if (key === "constructor") continue;
    Object.defineProperty(C.prototype, key, Object.getOwnPropertyDescriptor(StdWriter.prototype, key)!);
  }
  Object.setPrototypeOf(C.prototype, Object.prototype);
}

export function createStdio(): { stdin: Stdin; stdout: Stdout; stderr: Stderr } {
  return { stdin: new Stdin(), stdout: new Stdout(), stderr: new Stderr() };
}

function sizeOf(fd: number): { columns: number; rows: number } | undefined {
  if (!isTerminalFd(fd)) return undefined;
  try {
    if (fd === 1 && process.stdout.isTTY) return { columns: process.stdout.columns, rows: process.stdout.rows };
    if (fd === 2 && process.stderr.isTTY) return { columns: process.stderr.columns, rows: process.stderr.rows };
    // The stream holds a descriptor of its own (released by destroy(), which
    // leaves `fd` open); a fresh one per call also reads the current size.
    const ws = new (tty().WriteStream)(fd);
    try {
      const [columns, rows] = ws.getWindowSize();
      return { columns, rows };
    } finally {
      ws.destroy();
    }
  } catch {
    return undefined;
  }
}

export function consoleSize(): { columns: number; rows: number } {
  for (const fd of [0, 1, 2]) {
    const size = sizeOf(fd);
    if (size) return size;
  }
  throw new Error(
    "Could not get console size: stdin, stdout, and stderr are not connected to a terminal",
  );
}

/** Legacy `Deno.isatty(rid)`: never throws, `false` for unknown descriptors. */
export function isatty(rid: number): boolean {
  if (typeof rid !== "number" || !Number.isInteger(rid) || rid < 0 || rid > 0x7fffffff) return false;
  return isTerminalFd(rid);
}
