/** `link*`, `symlink*`, `readLink*`, `realPath*` (item 46 §3.3). */

import * as fs from "node:fs";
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

export function realPathSync(path: string | URL): string {
  const p = toPath(path, "realpath");
  return stripVerbatim(sync(() => fs.realpathSync.native(p), "realpath", p));
}

export async function realPath(path: string | URL): Promise<string> {
  const p = toPath(path, "realpath");
  return stripVerbatim(await async(() => fs.promises.realpath(p), "realpath", p));
}
