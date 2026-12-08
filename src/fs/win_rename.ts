/**
 * Windows rename fallback that matches Rust's `std::fs::rename` (and so
 * Deno 2.9.8).
 *
 * libuv's rename is `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` only. Rust tries
 * that first too, but when it fails with `ERROR_ACCESS_DENIED` it opens the
 * source with `DELETE` access and renames the handle with
 * `SetFileInformationByHandle(FileRenameInfoEx)`, passing
 * `FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS`.
 * POSIX semantics can replace a target that another handle still has open
 * (with delete sharing), or that a concurrent rename is replacing. Without
 * the fallback, the common write-temp-then-rename pattern fails on Bun with
 * EPERM when several writers race (Swamp's atomic writes do this), and
 * when the target is open (measured on Deno 2.9.8, Windows 11: Deno
 * replaces an open target; a read-only target fails on both).
 *
 * If the fallback fails, Rust reports the original `MoveFileExW` error,
 * except `ERROR_DIR_NOT_EMPTY`, which it reports instead. `posixRename`
 * returns which of those happened.
 *
 * `bun:ffi` is loaded on first use, only on Windows, and only after a
 * failed rename, so startup and the common path do not pay for it.
 */

import { resolve } from "node:path";

const DELETE = 0x0001_0000;
const FILE_SHARE_ALL = 0x7; // READ | WRITE | DELETE, as Rust's OpenOptions default
const OPEN_EXISTING = 3;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;
const FILE_FLAG_BACKUP_SEMANTICS = 0x0200_0000;
const FILE_RENAME_INFO_EX = 22; // FILE_INFO_BY_HANDLE_CLASS::FileRenameInfoEx
const FILE_RENAME_FLAG_REPLACE_IF_EXISTS = 0x1;
const FILE_RENAME_FLAG_POSIX_SEMANTICS = 0x2;
const ERROR_DIR_NOT_EMPTY = 145;
const INVALID_HANDLE = -1n;

interface Kernel32 {
  CreateFileW(name: Uint8Array, access: number, share: number, sa: null, disp: number, flags: number, tmpl: null): bigint;
  SetFileInformationByHandle(h: bigint, cls: number, info: Uint8Array, size: number): number;
  CloseHandle(h: bigint): number;
  GetLastError(): number;
}

let k32: Kernel32 | undefined;

/**
 * The Win32 error of the most recent `posixRename` call, 0 if it succeeded
 * (diagnostics and tests). Read with a second FFI call after the failing
 * one, so treat it as a hint: `"not-empty"` is also derived from it, and
 * src/fs/dir.ts re-checks the target directory when it reads `"failed"`.
 */
export let lastError = 0;

function kernel32(): Kernel32 {
  if (k32) return k32;
  // deno-lint-ignore no-require-imports
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  k32 = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
    SetFileInformationByHandle: { args: ["i64", "i32", "ptr", "u32"], returns: "i32" },
    CloseHandle: { args: ["i64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols as unknown as Kernel32;
  return k32;
}

/** A full path in Win32 verbatim form (`\\?\C:\...`, `\\?\UNC\server\share\...`). */
function verbatim(path: string): string {
  const full = resolve(path);
  if (full.startsWith("\\\\?\\") || full.startsWith("\\\\.\\")) return full;
  if (full.startsWith("\\\\")) return `\\\\?\\UNC\\${full.slice(2)}`;
  return `\\\\?\\${full}`;
}

function wide(s: string, nul: boolean): Uint8Array {
  return new Uint8Array(Buffer.from(nul ? `${s}\0` : s, "utf16le"));
}

/**
 * Renames `from` to `to` through `FileRenameInfoEx` with POSIX semantics.
 * `"ok"` on success, `"not-empty"` if the target is a non-empty directory,
 * `"failed"` otherwise (report the original error).
 */
export function posixRename(from: string, to: string): "ok" | "not-empty" | "failed" {
  lastError = 0;
  let api: Kernel32;
  try {
    api = kernel32();
  } catch {
    return "failed";
  }
  const h = BigInt(api.CreateFileW(
    wide(verbatim(from), true),
    DELETE,
    FILE_SHARE_ALL,
    null,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
    null,
  ));
  if (h === INVALID_HANDLE || h === 0n) {
    lastError = api.GetLastError();
    return "failed";
  }
  try {
    // FILE_RENAME_INFO on 64-bit Windows: Flags (u32) at 0, RootDirectory
    // (HANDLE) at 8, FileNameLength (u32, bytes, no NUL) at 16, FileName at 20.
    const name = wide(verbatim(to), false);
    const info = new Uint8Array(24 + name.byteLength);
    const view = new DataView(info.buffer);
    // No FILE_RENAME_FLAG_IGNORE_READONLY_ATTRIBUTE: Deno 2.9.8 on Windows
    // refuses to replace a read-only target (os error 5), and so does this.
    view.setUint32(0, FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS, true);
    view.setBigUint64(8, 0n, true);
    view.setUint32(16, name.byteLength, true);
    info.set(name, 20);
    if (api.SetFileInformationByHandle(h, FILE_RENAME_INFO_EX, info, info.byteLength)) return "ok";
    lastError = api.GetLastError();
    return lastError === ERROR_DIR_NOT_EMPTY ? "not-empty" : "failed";
  } finally {
    api.CloseHandle(h);
  }
}
