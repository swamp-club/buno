/**
 * What buno's `bun:ffi` calls into the C library share (src/fs/lock.ts,
 * src/pipe.ts). `bun:ffi` is loaded on first use (a synchronous
 * `require()`), so the polyfill's startup does not pay for it.
 */

import { constants as osConstants } from "node:os";

type BunFfi = typeof import("bun:ffi");

export function bunFfi(): BunFfi {
  return require("bun:ffi") as BunFfi;
}

/** Names the C library may be loaded by, most likely first. */
export function libcCandidates(): string[] {
  if (process.platform === "darwin") return ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"];
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  return ["libc.so.6", `libc.musl-${arch}.so.1`, `/lib/ld-musl-${arch}.so.1`, "libc.so"];
}

/** `errno` code name (`EWOULDBLOCK`, …) for a number, preferring the names `mapError` knows. */
export function errnoCode(n: number): string {
  const names = Object.entries(osConstants.errno as Record<string, number>).filter(([, v]) => v === n);
  if (names.length === 0) return "EIO";
  return (names.find(([k]) => k === "EAGAIN") ?? names[0]!)[0];
}
