/**
 * `stat*`, `lstat*`, `chmod*`, `chown*`, `utime*`, `truncate*`, `umask`.
 */

import * as fs from "node:fs";
import { async, isWindows, sync, toPath, toSeconds } from "./_util.ts";

/** `Deno.FileInfo`, in the key order of Deno 2.9.8's sync ops (see `toFileInfo`). */
export interface FileInfo {
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  mtime: Date | null;
  atime: Date | null;
  birthtime: Date | null;
  ctime: Date | null;
  dev: number;
  ino: number | null;
  mode: number | null;
  nlink: number | null;
  uid: number | null;
  gid: number | null;
  rdev: number | null;
  blksize: number | null;
  blocks: number | null;
  isBlockDevice: boolean | null;
  isCharDevice: boolean | null;
  isFifo: boolean | null;
  isSocket: boolean | null;
}

function date(ms: number | undefined): Date | null {
  if (ms === undefined || Number.isNaN(ms)) return null;
  return new Date(Math.trunc(ms));
}

/**
 * Maps node:fs `Stats` to `Deno.FileInfo` (unix-only fields are `null` on Windows, as in Deno).
 * Measured on Deno 2.9.8: the sync ops (`statSync`, `lstatSync`,
 * `FsFile.statSync`) list `ino` before `mode`, the async ones `mode` before
 * `ino`; `fromAsync` selects the latter.
 */
export function toFileInfo(s: fs.Stats, fromAsync = false): FileInfo {
  const unix = !isWindows;
  const inode = fromAsync ? { mode: s.mode, ino: s.ino } : { ino: s.ino, mode: s.mode };
  // A zero birthtime means the filesystem does not report one.
  const birth = s.birthtimeMs > 0 ? date(s.birthtimeMs) : null;
  return {
    isFile: s.isFile(),
    isDirectory: s.isDirectory(),
    isSymlink: s.isSymbolicLink(),
    size: s.size,
    mtime: date(s.mtimeMs),
    atime: date(s.atimeMs),
    birthtime: birth,
    ctime: date(s.ctimeMs),
    dev: s.dev,
    ...inode,
    nlink: s.nlink,
    uid: unix ? s.uid : null,
    gid: unix ? s.gid : null,
    rdev: unix ? s.rdev : null,
    blksize: unix ? s.blksize : null,
    blocks: s.blocks,
    isBlockDevice: unix ? s.isBlockDevice() : null,
    isCharDevice: unix ? s.isCharacterDevice() : null,
    isFifo: unix ? s.isFIFO() : null,
    isSocket: unix ? s.isSocket() : null,
  };
}

export function statSync(path: string | URL): FileInfo {
  const p = toPath(path, "stat");
  return toFileInfo(sync(() => fs.statSync(p), "stat", p));
}

export async function stat(path: string | URL): Promise<FileInfo> {
  const p = toPath(path, "stat");
  return toFileInfo(await async(() => fs.promises.stat(p), "stat", p), true);
}

export function lstatSync(path: string | URL): FileInfo {
  const p = toPath(path, "lstat");
  return toFileInfo(sync(() => fs.lstatSync(p), "lstat", p));
}

export async function lstat(path: string | URL): Promise<FileInfo> {
  const p = toPath(path, "lstat");
  return toFileInfo(await async(() => fs.promises.lstat(p), "lstat", p), true);
}

// Windows chmod does not follow symlinks, so Deno resolves the path first.

export function chmodSync(path: string | URL, mode: number): void {
  const p = toPath(path, "chmod");
  sync(() => fs.chmodSync(isWindows ? fs.realpathSync(p) : p, mode), "chmod", p);
}

export async function chmod(path: string | URL, mode: number): Promise<void> {
  const p = toPath(path, "chmod");
  await async(async () => fs.promises.chmod(isWindows ? await fs.promises.realpath(p) : p, mode), "chmod", p);
}

export function chownSync(path: string | URL, uid: number | null, gid: number | null): void {
  const p = toPath(path, "chown");
  sync(() => fs.chownSync(p, uid ?? -1, gid ?? -1), "chown", p);
}

export async function chown(path: string | URL, uid: number | null, gid: number | null): Promise<void> {
  const p = toPath(path, "chown");
  await async(() => fs.promises.chown(p, uid ?? -1, gid ?? -1), "chown", p);
}

export function utimeSync(path: string | URL, atime: number | Date, mtime: number | Date): void {
  const p = toPath(path, "utime");
  sync(() => fs.utimesSync(p, toSeconds(atime), toSeconds(mtime)), "utime", p);
}

export async function utime(path: string | URL, atime: number | Date, mtime: number | Date): Promise<void> {
  const p = toPath(path, "utime");
  await async(() => fs.promises.utimes(p, toSeconds(atime), toSeconds(mtime)), "utime", p);
}

/**
 * Deno's `coerceLen`, then its op's conversion of the number to a `u64`:
 * `null`, `undefined`, negatives and `NaN` become 0, and a fraction is
 * dropped (measured on 2.9.8: `truncate(1.9)` leaves 1 byte). node:fs would
 * throw a `RangeError` for anything but an integer.
 */
export function coerceLen(len: number | undefined | null): number {
  if (len == null || len < 0 || Number.isNaN(len)) return 0;
  return typeof len === "number" ? Math.trunc(len) : len;
}

/** Deno truncates without following a final symlink (`O_NOFOLLOW` → `FilesystemLoop`). */
const TRUNCATE_FLAGS = fs.constants.O_WRONLY | (isWindows ? 0 : (fs.constants.O_NOFOLLOW ?? 0));

export function truncateSync(name: string | URL, len?: number): void {
  const p = toPath(name, "truncate");
  sync(() => {
    const fd = fs.openSync(p, TRUNCATE_FLAGS);
    try {
      fs.ftruncateSync(fd, coerceLen(len));
    } finally {
      fs.closeSync(fd);
    }
  }, "truncate", p);
}

export async function truncate(name: string | URL, len?: number): Promise<void> {
  const p = toPath(name, "truncate");
  await async(async () => {
    const handle = await fs.promises.open(p, TRUNCATE_FLAGS);
    try {
      await handle.truncate(coerceLen(len));
    } finally {
      await handle.close();
    }
  }, "truncate", p);
}
