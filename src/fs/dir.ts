/**
 * `mkdir*`, `remove*`, `rename*`, `copyFile*`, `readDir*`.
 *
 * Measured on Deno 2.9.8: `mkdir` on an existing path throws
 * `AlreadyExists` unless `recursive`; `remove` without `recursive` removes
 * files and empty directories, throws a plain `Error` for a non-empty
 * directory and `NotFound` for a missing path; `copyFile` from a directory
 * throws a `TypeError` with `code: "EINVAL"` on Linux, `PermissionDenied` on
 * Windows, and `IsADirectory` on macOS (see `notRegularFile`); `readDir` yields
 * `{ name, isFile, isDirectory, isSymlink }` and throws `NotADirectory` for a
 * file (the sync form at the call, the async form on the first `next()`).
 */

import * as fs from "node:fs";
import { Busy, mapError } from "../errors.ts";
import { async, isWindows, sync, toPath, toPathPair } from "./_util.ts";
import { posixRename } from "./win_rename.ts";

export interface MkdirOptions {
  recursive?: boolean;
  mode?: number;
}

export interface RemoveOptions {
  recursive?: boolean;
}

export interface DirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
}

export function mkdirSync(path: string | URL, options?: MkdirOptions): void {
  const p = toPath(path, "mkdir");
  sync(() => fs.mkdirSync(p, { recursive: options?.recursive ?? false, mode: options?.mode ?? 0o777 }), "mkdir", p);
}

export async function mkdir(path: string | URL, options?: MkdirOptions): Promise<void> {
  const p = toPath(path, "mkdir");
  await async(
    () => fs.promises.mkdir(p, { recursive: options?.recursive ?? false, mode: options?.mode ?? 0o777 }),
    "mkdir",
    p,
  );
}

function removeTargetSync(p: string, recursive: boolean): void {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) {
    if (recursive) fs.rmSync(p, { recursive: true, force: false });
    else fs.rmdirSync(p);
  } else if (isWindows && st.isSymbolicLink()) {
    // A directory symlink or junction on Windows is removed with rmdir.
    try {
      fs.unlinkSync(p);
    } catch {
      fs.rmdirSync(p);
    }
  } else {
    fs.unlinkSync(p);
  }
}

export function removeSync(path: string | URL, options: RemoveOptions = {}): void {
  const p = toPath(path, "remove");
  sync(() => removeTargetSync(p, !!options.recursive), "remove", p);
}

export async function remove(path: string | URL, options: RemoveOptions = {}): Promise<void> {
  const p = toPath(path, "remove");
  const recursive = !!options.recursive;
  await async(async () => {
    const st = await fs.promises.lstat(p);
    if (st.isDirectory()) {
      if (recursive) await fs.promises.rm(p, { recursive: true, force: false });
      else await fs.promises.rmdir(p);
    } else if (isWindows && st.isSymbolicLink()) {
      try {
        await fs.promises.unlink(p);
      } catch {
        await fs.promises.rmdir(p);
      }
    } else {
      await fs.promises.unlink(p);
    }
  }, "remove", p);
}

/**
 * Rust renames with POSIX semantics on Windows: a directory replaces an
 * empty directory, and a non-empty one fails with ERROR_DIR_NOT_EMPTY
 * ("The directory is not empty. (os error 145)"). libuv's MoveFileExW
 * refuses both with EPERM. Returns the error to raise instead, `"retry"`
 * once an empty target directory is removed, or `undefined` to keep `err`.
 * The same directory under two names is left alone: removing the "target"
 * would remove the source.
 */
function windowsDirRename(err: unknown, from: string, to: string): unknown {
  const code = (err as { code?: string } | null)?.code;
  if (!isWindows || (code !== "EPERM" && code !== "EACCES")) return undefined;
  try {
    const src = fs.lstatSync(from);
    const dst = fs.lstatSync(to);
    if (!src.isDirectory() || !dst.isDirectory() || isSameFile(src, dst)) return undefined;
    if (fs.readdirSync(to).length > 0) return Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
    fs.rmdirSync(to);
    return "retry";
  } catch {
    return undefined;
  }
}

/**
 * Rust's fallback for a Windows rename that `MoveFileExW` refused with
 * ERROR_ACCESS_DENIED (EPERM from libuv): `FileRenameInfoEx` with POSIX
 * semantics (src/fs/win_rename.ts). `"ok"` if it renamed, an ENOTEMPTY error
 * if the target is a non-empty directory, `undefined` to keep the original
 * error.
 */
function windowsPosixRename(err: unknown, from: string, to: string): "ok" | Error | undefined {
  const code = (err as { code?: string } | null)?.code;
  if (!isWindows || (code !== "EPERM" && code !== "EACCES")) return undefined;
  const r = posixRename(from, to);
  if (r === "ok") return "ok";
  if (r === "not-empty") return Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
  return undefined;
}

/** The retried rename failed too (the EPERM had another cause): puts back the empty target it removed. */
function restoreRenameTarget(to: string): void {
  try {
    fs.mkdirSync(to);
  } catch {
    // The path is taken again or unreachable; the rename error is what matters.
  }
}

export function renameSync(oldpath: string | URL, newpath: string | URL): void {
  const [from, to] = toPathPair(oldpath, newpath, "rename");
  sync(() => {
    try {
      fs.renameSync(from, to);
    } catch (err) {
      const posix = windowsPosixRename(err, from, to);
      if (posix === "ok") return;
      if (posix) throw posix;
      const instead = windowsDirRename(err, from, to);
      if (instead !== "retry") throw instead ?? err;
      try {
        fs.renameSync(from, to);
      } catch (retryErr) {
        restoreRenameTarget(to);
        throw retryErr;
      }
    }
  }, "rename", from, to);
}

export async function rename(oldpath: string | URL, newpath: string | URL): Promise<void> {
  const [from, to] = toPathPair(oldpath, newpath, "rename");
  await async(async () => {
    try {
      await fs.promises.rename(from, to);
    } catch (err) {
      const posix = windowsPosixRename(err, from, to);
      if (posix === "ok") return;
      if (posix) throw posix;
      const instead = windowsDirRename(err, from, to);
      if (instead !== "retry") throw instead ?? err;
      try {
        await fs.promises.rename(from, to);
      } catch (retryErr) {
        restoreRenameTarget(to);
        throw retryErr;
      }
    }
  }, "rename", from, to);
}

const isMac = process.platform === "darwin";

function osError(code: string, from: string, to: string): Error {
  return mapError(Object.assign(new Error(code), { code }), "copy", from, to) as Error;
}

/**
 * Deno's error for copying a directory: Rust's own check on Linux; on
 * Windows `CopyFileExW` fails with ERROR_ACCESS_DENIED; on macOS Deno's own
 * copy reads the directory and fails with EISDIR.
 */
function notRegularFile(from: string, to: string): Error {
  if (isWindows) return osError("EPERM", from, to);
  if (isMac) return osError("EISDIR", from, to);
  const err = new TypeError(
    `the source path is neither a regular file nor a symlink to a regular file: copy '${from}' -> '${to}'`,
  ) as TypeError & { code?: string };
  err.code = "EINVAL";
  return err;
}

function sameFile(from: string, to: string): TypeError {
  const err = new TypeError(
    `Source and destination paths refer to the same file: copy '${from}' -> '${to}'`,
  ) as TypeError & { code?: string };
  err.code = "EINVAL";
  return err;
}

function isSameFile(a: fs.Stats, b: fs.Stats | undefined): boolean {
  return !!b && a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
}

/**
 * Copying a directory. On macOS Deno copies a source of up to 128 KiB itself
 * (ext/fs/std_fs.rs `copy_file`): it opens the source, then creates the
 * destination with the source's permissions before the first read fails,
 * so the empty file is left behind (an unreadable directory fails at the
 * first step, with no destination). A larger directory goes through
 * clonefile(), which is not emulated.
 */
function copyDirectory(src: fs.Stats, from: string, to: string): never {
  if (isMac && src.size <= 128 * 1024) {
    fs.closeSync(fs.openSync(from, fs.constants.O_RDONLY));
    const mode = src.mode & 0o7777;
    const fd = fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, mode);
    try {
      if (fs.fstatSync(fd).isFile()) fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
  }
  throw notRegularFile(from, to);
}

function copyError(err: unknown, from: string, to: string): unknown {
  const code = (err as { code?: string }).code;
  if (code === "EISDIR" || code === "ENOTSUP") {
    try {
      // Rust's own check (Linux) covers every non-regular source; on macOS
      // and Windows `notRegularFile` is the error for a directory only.
      const st = fs.statSync(from);
      if (!st.isFile() && (st.isDirectory() || (!isWindows && !isMac))) return notRegularFile(from, to);
    } catch {
      // fall through
    }
  }
  return mapError(err, "copy", from, to);
}

export function copyFileSync(fromPath: string | URL, toPath_: string | URL): void {
  const [from, to] = toPathPair(fromPath, toPath_, "copy");
  try {
    const src = fs.statSync(from);
    if (src.isDirectory()) copyDirectory(src, from, to);
    // Copying a file onto itself would truncate it.
    if (isSameFile(src, fs.statSync(to, { throwIfNoEntry: false }))) throw sameFile(from, to);
    fs.copyFileSync(from, to);
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw copyError(err, from, to);
  }
}

export async function copyFile(fromPath: string | URL, toPath_: string | URL): Promise<void> {
  const [from, to] = toPathPair(fromPath, toPath_, "copy");
  try {
    const src = await fs.promises.stat(from);
    if (src.isDirectory()) copyDirectory(src, from, to);
    const dst = await fs.promises.stat(to).catch(() => undefined);
    if (isSameFile(src, dst)) throw sameFile(from, to);
    await fs.promises.copyFile(from, to);
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw copyError(err, from, to);
  }
}

/** Deno's entries come straight from an op: null-prototype objects. */
function toEntry(d: fs.Dirent): DirEntry {
  const e: DirEntry = Object.create(null);
  e.name = d.name;
  e.isFile = d.isFile();
  e.isDirectory = d.isDirectory();
  e.isSymlink = d.isSymbolicLink();
  return e;
}

export function readDirSync(path: string | URL): IteratorObject<DirEntry> {
  const p = toPath(path, "readdir");
  const entries = sync(() => fs.readdirSync(p, { withFileTypes: true }), "readdir", p);
  return entries.map(toEntry)[Symbol.iterator]();
}

export function readDir(path: string | URL): AsyncIterable<DirEntry> {
  const p = toPath(path, "readdir");
  return {
    [Symbol.asyncIterator](): AsyncIterableIterator<DirEntry> {
      let entries: DirEntry[] | undefined;
      let i = 0;
      let finished = false;
      let pending = false;
      const it: AsyncIterableIterator<DirEntry> = {
        async next(): Promise<IteratorResult<DirEntry>> {
          if (finished) return { value: undefined, done: true };
          if (entries === undefined) {
            // Deno runs each next() as an op on one resource; a second call
            // while the directory is being read fails with Busy.
            if (pending) throw new Busy("Resource is unavailable because it is in use by a promise");
            pending = true;
            try {
              entries = (await async(() => fs.promises.readdir(p, { withFileTypes: true }), "readdir", p)).map(
                toEntry,
              );
            } finally {
              pending = false;
            }
          }
          if (i >= entries.length) {
            finished = true;
            return { value: undefined, done: true };
          }
          return { value: entries[i++]!, done: false };
        },
        async return(value?: unknown): Promise<IteratorResult<DirEntry>> {
          finished = true;
          return { value: value as DirEntry, done: true };
        },
        [Symbol.asyncIterator]() {
          return it;
        },
      };
      return it;
    },
  };
}
