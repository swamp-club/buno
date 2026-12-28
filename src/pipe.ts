/**
 * Real pipes for a child's `piped` stdout and stderr on Linux.
 *
 * Bun (1.4) gives a child a socket for `"pipe"`. Linux cannot open a socket
 * through `/dev/stdout`, `/dev/stderr` or `/proc/self/fd/N` (ENXIO), so
 * `sh -c "cmd > /dev/stdout"` fails; Deno's children get pipes, where it
 * works. Elsewhere such an open duplicates the descriptor, whatever it is, so
 * Bun's sockets do.
 *
 * `pipe2(2)` comes from the C library through `bun:ffi`. `Bun.spawnSync`
 * cannot read a pipe of ours while the child runs (a child that writes more
 * than the pipe holds would block forever), so `outputSync()` spawns with
 * `Bun.spawn` and does the reading (`poll(2)`) and waiting here. It must not
 * take the child's status from Bun, which reaps the child on the event loop:
 * `waitid(2)` with `WNOWAIT` reads the status and leaves the child to Bun.
 */

import { closeSync, readSync } from "node:fs";
import { constants as osConstants } from "node:os";
import type { Readable } from "node:stream";
import { mapError } from "./errors.ts";
import { bunFfi, errnoCode, libcCandidates } from "./libc.ts";

const O_CLOEXEC = 0o2000000;
const POLLIN = 1;
const RLIMIT_NOFILE = 7;
const P_PID = 1;
const WEXITED = 4;
const WNOWAIT = 0x01000000;
/** `si_code` of a child that called `exit`; any other was killed by a signal. */
const CLD_EXITED = 1;
/** The same number on every architecture Bun supports. */
const SYS_PIDFD_OPEN = 434;

interface Libc {
  pipe2(fds: Int32Array, flags: number): number;
  poll(fds: Int32Array, count: number, timeout: number): number;
  waitid(idtype: number, id: number, info: Int32Array, options: number): number;
  errno(): number;
  /** How many descriptors the process may have open. */
  maxDescriptors: number;
  /**
   * Whether Bun watches children through pidfds. Where it cannot (kernels
   * before 5.3, some sandboxes) a thread of its own reaps them at once, and
   * their status cannot be read here.
   */
  pidfd: boolean;
}

/** `null` where pipes of our own are not used. */
let libc: Libc | null | undefined;

function loadLibc(): Libc | null {
  if (process.platform !== "linux") return null;
  const paths = libcCandidates();
  for (let i = 0; i < paths.length; i++) {
    try {
      const { dlopen, read } = bunFfi();
      const { symbols } = dlopen(paths[i]!, {
        pipe2: { args: ["ptr", "i32"], returns: "i32" },
        poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
        waitid: { args: ["i32", "u32", "ptr", "i32"], returns: "i32" },
        getrlimit: { args: ["i32", "ptr"], returns: "i32" },
        syscall: { args: ["i64", "i64", "i64"], returns: "i64" },
        __errno_location: { args: [], returns: "ptr" },
      });
      const pidfd = Number(symbols.syscall(SYS_PIDFD_OPEN, process.pid, 0));
      if (pidfd >= 0) closeSync(pidfd);
      // `struct rlimit`: the soft limit, then the hard one.
      const limits = new BigUint64Array(2);
      const limited = symbols.getrlimit(RLIMIT_NOFILE, limits) === 0;
      return {
        pipe2: symbols.pipe2 as unknown as Libc["pipe2"],
        poll: symbols.poll as unknown as Libc["poll"],
        waitid: symbols.waitid as unknown as Libc["waitid"],
        errno: () => read.i32(symbols.__errno_location() as never, 0),
        maxDescriptors: limited ? Number(limits[0]) : Infinity,
        pidfd: pidfd >= 0 && !process.env.BUN_FEATURE_FLAG_FORCE_WAITER_THREAD,
      };
    } catch {
      // Not this name.
    }
  }
  return null;
}

export class Pipe {
  #read: number;
  #write: number;

  constructor(read: number, write: number) {
    this.#read = read;
    this.#write = write;
  }

  /** The descriptor the child gets. */
  get writeFd(): number {
    return this.#write;
  }

  get readFd(): number {
    return this.#read;
  }

  /** Once the child has its copy, or was not spawned: the pipe ends only when no one holds a write end. */
  closeWrite(): void {
    if (this.#write >= 0) closeSync(this.#write);
    this.#write = -1;
  }

  closeRead(): void {
    if (this.#read >= 0) closeSync(this.#read);
    this.#read = -1;
  }

  close(): void {
    this.closeWrite();
    this.closeRead();
  }

  /**
   * What the child writes. Bun (1.4) duplicates the descriptor when the
   * stream gets its reader, and closes only the duplicate: call `closeRead()`
   * then (not before), or every stream being read holds two descriptors.
   */
  stream(): ReadableStream<Uint8Array> {
    return Bun.file(this.#read).stream();
  }
}

/** A pipe for a child to write to; undefined to use Bun's (not Linux, no C library, no descriptors left). */
export function openPipe(): Pipe | undefined {
  libc ??= loadLibc();
  if (libc === null) return undefined;
  const fds = new Int32Array(2);
  if (libc.pipe2(fds, O_CLOEXEC) !== 0) return undefined;
  const pipe = new Pipe(fds[0]!, fds[1]!);
  if (fds[0]! > 2 && fds[1]! > 2) return pipe;
  // The program closed one of 0, 1 and 2, which Bun takes for the process's
  // own streams. While this pipe has the number, the next one gets another.
  const next = openPipe();
  pipe.close();
  return next;
}

/** `Readable.fromWeb()` of one of Bun's own streams; the types lack the two methods. */
type NativeReadable = Readable & { ref?(): void; unref?(): void };

/** Readers of children nobody can read from any more, which are still running. */
const abandoned = new Set<PipeReader>();
const owners = new FinalizationRegistry<PipeReader>((reader) => void reader.drain());

/**
 * Reads what a spawned child writes to `pipe`, and closes our copy of it.
 *
 * It starts at once and stays up to 64 KB ahead: from then on the descriptor
 * is Bun's, which closes it when the output ends, or the Worker that spawned
 * the child, and a process that runs out of descriptors later can still read.
 * A web stream of Bun's holds the event loop until the output ends, whatever
 * `Subprocess.unref()` says; this holds it only while a read waits, and not
 * after `unref()`, as in Deno. For that the first one in a process loads
 * node:stream (about 7 ms), so make it before the child is spawned;
 * `Command#output()` and `outputSync()` do not.
 */
export class PipeReader {
  #stream: NativeReadable;
  #chunks: AsyncIterator<Uint8Array, undefined>;
  #waiting = false;
  #wanted = true;
  #held = false;

  constructor(pipe: Pipe) {
    const { Readable } = require("node:stream") as typeof import("node:stream");
    const stream: NativeReadable = Readable.fromWeb(pipe.stream() as never);
    this.#stream = stream;
    this.#chunks = stream[Symbol.asyncIterator]();
    // `read()` reports it; until then nobody listens.
    stream.on("error", () => {});
    stream.read(0);
    pipe.closeRead();
    // A new stream holds the event loop, but only a counted `ref()` can be undone.
    stream.ref?.();
    stream.unref?.();
  }

  async read(): Promise<IteratorResult<Uint8Array, undefined>> {
    this.#waiting = true;
    this.#hold();
    try {
      return await this.#chunks.next();
    } finally {
      this.#waiting = false;
      this.#hold();
    }
  }

  async cancel(): Promise<void> {
    this.#stream.destroy();
  }

  ref(wanted: boolean): void {
    this.#wanted = wanted;
    this.#hold();
  }

  #hold(): void {
    const hold = this.#waiting && this.#wanted;
    if (hold === this.#held) return;
    this.#held = hold;
    if (hold) this.#stream.ref?.();
    else this.#stream.unref?.();
  }

  /**
   * Once `owner`, the only way to the output, is collected, the rest is read
   * and dropped: closing the pipe would kill a child that still writes (SIGPIPE).
   */
  drainAfter(owner: object): void {
    owners.register(owner, this);
  }

  async drain(): Promise<void> {
    abandoned.add(this);
    try {
      while (!(await this.#chunks.next()).done);
    } catch {
      // Cancelled, or failed: closed as well.
    }
    abandoned.delete(this);
  }
}

/**
 * Bun closes a child's pidfd on the event loop, so each synchronous child
 * holds a descriptor until the caller lets the loop run: a loop of
 * thousands would run out of them.
 */
const MAX_UNREAPED = 128;
let unreaped = 0;

/** Descriptors `outputSync()` leaves free: `Bun.spawnSync`, which holds none afterwards, needs some itself. */
const SPARE_DESCRIPTORS = 32;

/**
 * Whether the process is about to run out of descriptors; asked while the
 * child's pipes are open. A new descriptor is always the lowest free one, so
 * one opened now comes after those of the children Bun has not reaped.
 */
export function nearDescriptorLimit(): boolean {
  const probe = openPipe();
  if (!probe) return true;
  const near = Math.max(probe.readFd, probe.writeFd) >= libc!.maxDescriptors - SPARE_DESCRIPTORS;
  probe.close();
  return near;
}

async function countUntilReaped(exited: Promise<unknown>): Promise<void> {
  unreaped++;
  try {
    // Not `.then()`, which user code may have replaced (see src/command.ts).
    await exited;
  } catch {
    // It rejects where the system reaps children itself (SIGCHLD ignored):
    // `waitid` fails then too, and the caller gets that error.
  }
  unreaped--;
}

/** Whether `waitForOutput` can be used now; otherwise `Bun.spawnSync` has to do. */
export function canWaitForOutput(): boolean {
  libc ??= loadLibc();
  return libc !== null && libc.pidfd && unreaped < MAX_UNREAPED;
}

function libcError(errno: number): unknown {
  const code = errnoCode(errno);
  return mapError(Object.assign(new Error(code), { code, errno: -errno }));
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i]!.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, offset);
    offset += chunks[i]!.byteLength;
  }
  return out;
}

/**
 * Blocks until every pipe has ended and the child `proc` has exited. Returns
 * what each pipe held (and closes it), and the exit code or signal number.
 */
export function waitForOutput(
  proc: { pid: number; exited: Promise<unknown>; unref(): void },
  pipes: Pipe[],
): { output: Uint8Array<ArrayBuffer>[]; exitCode: number | null; signal: number | null } {
  const c = libc!;
  const EINTR = osConstants.errno.EINTR;
  void countUntilReaped(proc.exited);
  // Nothing is left to wait for on the event loop.
  proc.unref();
  const chunks: Uint8Array[][] = [];
  for (let i = 0; i < pipes.length; i++) chunks[i] = [];
  try {
    const buffer = new Uint8Array(64 * 1024);
    // `struct pollfd`: the descriptor, then `events` and `revents` (16 bits
    // each). A negative descriptor is skipped.
    const fds = new Int32Array(pipes.length * 2);
    for (let i = 0; i < pipes.length; i++) fds[i * 2] = pipes[i]!.readFd;
    let open = pipes.length;
    while (open > 0) {
      for (let i = 0; i < pipes.length; i++) fds[i * 2 + 1] = POLLIN;
      if (c.poll(fds, pipes.length, -1) < 0) {
        const errno = c.errno();
        if (errno === EINTR) continue;
        throw libcError(errno);
      }
      for (let i = 0; i < pipes.length; i++) {
        if (fds[i * 2]! < 0 || fds[i * 2 + 1]! >>> 16 === 0) continue;
        const n = readSync(fds[i * 2]!, buffer, 0, buffer.byteLength, null);
        if (n > 0) {
          chunks[i]![chunks[i]!.length] = buffer.slice(0, n);
          continue;
        }
        pipes[i]!.closeRead();
        fds[i * 2] = -1;
        open--;
      }
    }
  } finally {
    for (let i = 0; i < pipes.length; i++) pipes[i]!.closeRead();
  }
  const output: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < pipes.length; i++) output[i] = concat(chunks[i]!);
  // `siginfo_t` (128 bytes): `si_code` is its third int, `si_status` its seventh.
  const info = new Int32Array(32);
  while (c.waitid(P_PID, proc.pid, info, WEXITED | WNOWAIT) !== 0) {
    const errno = c.errno();
    if (errno !== EINTR) throw libcError(errno);
  }
  const exited = info[2] === CLD_EXITED;
  return { output, exitCode: exited ? info[6]! : null, signal: exited ? null : info[6]! };
}
