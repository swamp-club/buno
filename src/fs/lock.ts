/**
 * Advisory whole-file locks for `Deno.FsFile` (B11).
 *
 * Bun has no file-locking API, so the locks go through `bun:ffi`, which Bun
 * labels experimental. The FFI surface is
 * kept to fixed integer signatures:
 * - POSIX (Linux, macOS): `flock(2)`, plus the libc errno accessor
 *   (`__errno_location` / `__error`) to tell `EWOULDBLOCK` from a real
 *   failure. `flock` locks belong to the open file description, so two
 *   descriptors for one file conflict even within a process, as Deno's do
 *   (measured on 2.9.8). Taking a lock while holding one converts it
 *   (`flock` semantics); unlocking an unlocked file succeeds.
 * - Windows (not run here): the descriptor's
 *   `HANDLE` comes from `uv_get_osfhandle`, exported by the Bun executable
 *   itself (B11: the CRT `_get_osfhandle` crashes the process on a Bun
 *   descriptor). `LockFileEx`/`UnlockFileEx` lock the whole file
 *   (offset 0, length 2^64 - 1), as Rust's `File::lock` does. Locks taken
 *   on one handle stack rather than convert (Deno 2.9.8 on Windows: a
 *   shared lock taken while holding an exclusive one leaves it exclusive),
 *   so unlocking releases every lock the handle holds; unlocking an
 *   unlocked file throws, as Rust's `File::unlock` does there.
 *
 * A blocking async `lock()` must not block the event loop: it retries the
 * non-blocking form with a capped backoff (1 ms doubling to 20 ms), so it
 * is acquired within ~20 ms of the holder's release. Waiters are not
 * queued in the kernel, so a waiting exclusive lock can be overtaken by
 * shared locks that keep re-acquiring. `lockSync()` blocks the thread, as
 * Deno's does.
 *
 * `bun:ffi` is loaded on first use (a synchronous `require()`), so the
 * polyfill's startup does not pay for it.
 */

import { constants as osConstants } from "node:os";
import { mapError } from "../errors.ts";

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const LOCKFILE_FAIL_IMMEDIATELY = 0x1;
const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const ERROR_LOCK_VIOLATION = 33;
const ERROR_NOT_LOCKED = 158;
const ERROR_IO_PENDING = 997;
const MAX_U32 = 0xffffffff;

const isWindows = process.platform === "win32";

interface Ffi {
  /** One lock attempt. Returns `false` only when `nonBlocking` and the lock is held elsewhere. */
  lock(fd: number, exclusive: boolean, nonBlocking: boolean): boolean;
  unlock(fd: number): void;
}

let ffi: Ffi | undefined;

function loadFfi(): Ffi {
  return (ffi ??= isWindows ? windowsFfi() : posixFfi());
}

type BunFfi = typeof import("bun:ffi");

function bunFfi(): BunFfi {
  return require("bun:ffi") as BunFfi;
}

function libcCandidates(): string[] {
  if (process.platform === "darwin") return ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"];
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return ["libc.so.6", `libc.musl-${arch}.so.1`, `/lib/ld-musl-${arch}.so.1`, "libc.so"];
}

/** `errno` code name (`EWOULDBLOCK`, …) for a number, preferring the names `mapError` knows. */
function errnoCode(n: number): string {
  const names = Object.entries(osConstants.errno as Record<string, number>).filter(([, v]) => v === n);
  if (names.length === 0) return "EIO";
  return (names.find(([k]) => k === "EAGAIN") ?? names[0]!)[0];
}

function posixFfi(): Ffi {
  const { dlopen, read } = bunFfi();
  const errnoSymbol = process.platform === "darwin" ? "__error" : "__errno_location";
  let lib: ReturnType<typeof open> | undefined;
  const open = (path: string) =>
    dlopen(path, {
      flock: { args: ["i32", "i32"], returns: "i32" },
      [errnoSymbol]: { args: [], returns: "ptr" },
    });
  let lastError: unknown;
  for (const path of libcCandidates()) {
    try {
      lib = open(path);
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!lib) throw lastError;
  const flock = lib.symbols.flock as (fd: number, op: number) => number;
  const errnoPtr = lib.symbols[errnoSymbol] as () => number;
  const EINTR = osConstants.errno.EINTR;
  const EWOULDBLOCK = osConstants.errno.EWOULDBLOCK ?? osConstants.errno.EAGAIN;
  /** `flock`, retried on EINTR; returns 0 or the errno. */
  const call = (fd: number, op: number): number => {
    for (;;) {
      if (flock(fd, op) === 0) return 0;
      // Read errno straight after the call, before anything else can set it.
      const errno = read.i32(errnoPtr() as never, 0);
      if (errno !== EINTR) return errno;
    }
  };
  const fail = (errno: number) => {
    const code = errnoCode(errno);
    return mapError(Object.assign(new Error(code), { code, errno: -errno }));
  };
  return {
    lock(fd, exclusive, nonBlocking) {
      const errno = call(fd, (exclusive ? LOCK_EX : LOCK_SH) | (nonBlocking ? LOCK_NB : 0));
      if (errno === 0) return true;
      if (nonBlocking && (errno === EWOULDBLOCK || errno === osConstants.errno.EAGAIN)) return false;
      throw fail(errno);
    },
    unlock(fd) {
      const errno = call(fd, LOCK_UN);
      if (errno !== 0) throw fail(errno);
    },
  };
}

function windowsFfi(): Ffi {
  const { dlopen } = bunFfi();
  let uv: (fd: number) => bigint | number;
  try {
    uv = dlopen(process.execPath, {
      uv_get_osfhandle: { args: ["i32"], returns: "i64" },
    }).symbols.uv_get_osfhandle as (fd: number) => bigint;
  } catch {
    throw new Error("FsFile locks need uv_get_osfhandle, which this Bun executable does not export");
  }
  const k32 = dlopen("kernel32.dll", {
    LockFileEx: { args: ["ptr", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
    UnlockFileEx: { args: ["ptr", "u32", "u32", "u32", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols as unknown as {
    LockFileEx(h: number, flags: number, reserved: number, lo: number, hi: number, ov: Uint8Array): number;
    UnlockFileEx(h: number, reserved: number, lo: number, hi: number, ov: Uint8Array): number;
    GetLastError(): number;
  };
  const handle = (fd: number): number => {
    const h = BigInt(uv(fd));
    if (h === 0n || h === -1n) {
      throw mapError(Object.assign(new Error("EBADF"), { code: "EBADF" }));
    }
    return Number(h);
  };
  const winError = (code: number) => {
    const err = new Error(`os error ${code}`) as Error & { code?: string; errno?: number };
    // Win32 errors that reach here have no errno twin `mapError` knows; surface them plainly.
    err.code = code === 6 ? "EBADF" : "EIO";
    err.errno = code;
    return mapError(err);
  };
  const unlockHandle = (h: number): number =>
    k32.UnlockFileEx(h, 0, MAX_U32, MAX_U32, new Uint8Array(32)) ? 0 : k32.GetLastError();
  return {
    lock(fd, exclusive, nonBlocking) {
      const h = handle(fd);
      const flags = (exclusive ? LOCKFILE_EXCLUSIVE_LOCK : 0) | (nonBlocking ? LOCKFILE_FAIL_IMMEDIATELY : 0);
      if (k32.LockFileEx(h, flags, 0, MAX_U32, MAX_U32, new Uint8Array(32))) return true;
      const code = k32.GetLastError();
      if (nonBlocking && (code === ERROR_LOCK_VIOLATION || code === ERROR_IO_PENDING)) return false;
      throw winError(code);
    },
    unlock(fd) {
      const h = handle(fd);
      const code = unlockHandle(h);
      // As Rust's File::unlock: unlocking an unlocked handle is an error on
      // Windows (Deno 2.9.8: "The segment is already unlocked. (os error 158)").
      if (code === ERROR_NOT_LOCKED) throw new Error("The segment is already unlocked. (os error 158)");
      if (code !== 0) throw winError(code);
      // A handle can hold a shared and an exclusive lock at once; release both.
      unlockHandle(h);
    },
  };
}

/** Blocks until the lock is held. */
export function lockSync(fd: number, exclusive: boolean): void {
  loadFfi().lock(fd, exclusive, false);
}

/** `true` if the lock was taken, `false` if another holder has a conflicting one. */
export function tryLockSync(fd: number, exclusive: boolean): boolean {
  return loadFfi().lock(fd, exclusive, true);
}

export function unlockSync(fd: number): void {
  loadFfi().unlock(fd);
}

/** Waits for the lock without blocking the event loop (non-blocking attempts with backoff). */
export async function lock(fd: number, exclusive: boolean): Promise<void> {
  const f = loadFfi();
  let delay = 1;
  while (!f.lock(fd, exclusive, true)) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 20);
  }
}
