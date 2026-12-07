/** `link*`, `symlink*`, `readLink*`, `realPath*`. */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { async, isWindows, sync, toPath, toPathPair } from "./_util.ts";

export interface SymlinkOptions {
  type?: "file" | "dir" | "junction";
}

export function linkSync(oldpath: string | URL, newpath: string | URL): void {
  const [from, to] = toPathPair(oldpath, newpath, "link");
  sync(() => fs.linkSync(from, to), "link", from, to);
}

export async function link(oldpath: string | URL, newpath: string | URL): Promise<void> {
  const [from, to] = toPathPair(oldpath, newpath, "link");
  await async(() => fs.promises.link(from, to), "link", from, to);
}

function symlinkType(options: SymlinkOptions | undefined): fs.symlink.Type | undefined {
  if (!isWindows) return undefined;
  return options?.type;
}

export function symlinkSync(oldpath: string | URL, newpath: string | URL, options?: SymlinkOptions): void {
  const [from, to] = toPathPair(oldpath, newpath, "symlink");
  sync(() => fs.symlinkSync(from, to, symlinkType(options)), "symlink", from, to);
}

export async function symlink(oldpath: string | URL, newpath: string | URL, options?: SymlinkOptions): Promise<void> {
  const [from, to] = toPathPair(oldpath, newpath, "symlink");
  await async(() => fs.promises.symlink(from, to, symlinkType(options)), "symlink", from, to);
}

export function readLinkSync(path: string | URL): string {
  const p = toPath(path, "readlink");
  return sync(() => fs.readlinkSync(p), "readlink", p);
}

export async function readLink(path: string | URL): Promise<string> {
  const p = toPath(path, "readlink");
  return await async(() => fs.promises.readlink(p), "readlink", p);
}

/** Deno strips the `\\?\` verbatim prefix Windows canonicalization adds. */
function stripVerbatim(p: string): string {
  if (!isWindows) return p;
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

/**
 * Bun's realpath on macOS opens the file to read its path back, which a
 * Unix socket refuses (EOPNOTSUPP, "os error 102"); realpath(3), which Deno
 * uses, resolves it. A path that is not itself a symlink resolves to its
 * resolved parent plus its name; a symlink to the socket (macOS's
 * /var/run/docker.sock) is followed by hand, up to the system's limit of 32.
 */
function realPathOfUnopenable(p: string, err: unknown, links = 0): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code !== "EOPNOTSUPP" && code !== "ENOTSUP" && code !== "ENXIO") throw err;
  const dir = fs.realpathSync.native(nodePath.dirname(p));
  const entry = nodePath.join(dir, nodePath.basename(p));
  if (!fs.lstatSync(entry).isSymbolicLink()) return entry;
  if (links >= 32) throw err;
  // A link's target is relative to the (real) directory that holds the link.
  const target = nodePath.resolve(dir, fs.readlinkSync(entry));
  try {
    return fs.realpathSync.native(target);
  } catch (targetErr) {
    return realPathOfUnopenable(target, targetErr, links + 1);
  }
}

export function realPathSync(path: string | URL): string {
  const p = toPath(path, "realpath");
  return stripVerbatim(sync(() => {
    try {
      return fs.realpathSync.native(p);
    } catch (err) {
      return realPathOfUnopenable(p, err);
    }
  }, "realpath", p));
}

export async function realPath(path: string | URL): Promise<string> {
  const p = toPath(path, "realpath");
  return stripVerbatim(await async(async () => {
    try {
      return await fs.promises.realpath(p);
    } catch (err) {
      return realPathOfUnopenable(p, err);
    }
  }, "realpath", p));
}
