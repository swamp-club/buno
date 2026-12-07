/**
 * `Deno.watchFs` and `Deno.FsWatcher` over `node:fs.watch`
 * (B13).
 *
 * Measured on Deno 2.9.8 (Linux, inotify through the notify crate):
 * - Events are null-prototype `{ kind, paths, flag }` objects with
 *   absolute paths (a relative watch path is resolved against the cwd,
 *   without `./` segments) and `flag: null`. Writing a new file reports `create`, `modify`, `access`;
 *   a later write `modify`, `access`; `chmod` `modify`; removal `remove`;
 *   a rename `remove` (old), `rename` (new), `rename` (old, new).
 * - A missing path throws `NotFound` "No path was found." (on Windows an
 *   `Error` "Input watch path is neither a file nor a directory").
 * - Events are queued while nobody iterates. Past 1024 queued events the
 *   queue is replaced by one `{ kind: "any", paths: [<roots>], flag:
 *   "rescan" }` event, and events are dropped until that event is read.
 * - An idle watcher does not keep the process alive; a pending `next()`
 *   does, unless `unref()` was called. `close()` is idempotent and ends
 *   every pending and later `next()` with `done: true`; `return()` closes.
 *
 * Node reports only `rename` and `change` with a relative file name, so
 * kinds are inferred with an `lstat` when the event is delivered:
 * - `change` → `modify`.
 * - `rename` of a path that no longer exists → `remove`.
 * - `rename` of a path that exists → `create`, except that a path last
 *   seen with the same inode is a `modify` (on macOS, FSEvents reports
 *   every event, content changes included, as `rename`; B13), and an
 *   inode/mtime match with a path removed within the last 50 ms is a
 *   move, reported as Deno reports it: `rename` (new), `rename` (old, new).
 *   On macOS an existing path born before the watcher started is a
 *   `modify` too, and a new non-empty file is `create` then `modify`
 *   (FSEvents folds the write into the creation record; notify splits it).
 *   On macOS a short-lived file's create, write and rename can arrive as
 *   one record for a path already gone, which reads as remove + create.
 * Not reproduced: `access` (close-after-write) and `other` events, and
 * moves of files the watcher has not seen since it started (reported as
 * `remove` + `create`). Node's recursive watch also reports entries in
 * directories created after the watch starts (`mkdir -p a/b/c` gives all
 * three), where Deno reports only `a`.
 *
 * Delivery is best-effort: Bun has open reports of `fs.watch` dropping
 * events under bursts on all three platforms, and an inode that is freed
 * and reused within 50 ms can make a remove + create look like a move.
 * Consumers should debounce and re-scan, as Swamp's do.
 */

import * as fs from "node:fs";
import { join, resolve, sep } from "node:path";
import { NotFound, mapError } from "../errors.ts";

export type FsEventKind = "any" | "access" | "create" | "modify" | "rename" | "remove" | "other";

export interface FsEvent {
  kind: FsEventKind;
  paths: string[];
  flag: "rescan" | null;
}

export interface WatchFsOptions {
  recursive?: boolean;
  ignore?: string | string[];
}

const QUEUE_CAPACITY = 1024;
const MOVE_WINDOW_MS = 50;
const isWindows = process.platform === "win32";
const isDarwin = process.platform === "darwin";

const watcherKey = Symbol("FsWatcher");

interface Seen {
  ino: number;
  mtimeMs: number;
}

interface Removed extends Seen {
  path: string;
  at: number;
}

type Waiter = (result: IteratorResult<FsEvent>) => void;

/** Deno's events are null-prototype objects (measured). */
function event(kind: FsEventKind, paths: string[], flag: FsEvent["flag"] = null): FsEvent {
  const e = Object.create(null) as FsEvent;
  e.kind = kind;
  e.paths = paths;
  e.flag = flag;
  return e;
}

export class FsWatcher implements AsyncIterableIterator<FsEvent>, Disposable {
  #watchers: fs.FSWatcher[] = [];
  #roots: string[];
  #ignore: string[];
  #queue: FsEvent[] = [];
  #waiters: Waiter[] = [];
  #closed = false;
  #overflowed = false;
  #unrefed = false;
  #started = Date.now();
  /** Inode and mtime of paths seen in events, to tell a modify or a move from a create. */
  #seen = new Map<string, Seen>();
  #removed: Removed | undefined;

  constructor(key: symbol, roots: string[], recursive: boolean, ignore: string[]) {
    if (key !== watcherKey) throw new TypeError("Illegal constructor");
    // macOS: FSEvents reports real paths, and Bun's watcher delivers no
    // events for a root reached through a symlink (/var → /private/var);
    // Deno (notify) canonicalizes its roots too.
    if (isDarwin) {
      const real = (p: string) => {
        try {
          return fs.realpathSync(p);
        } catch {
          return p;
        }
      };
      roots = roots.map(real);
      ignore = ignore.map(real);
    }
    this.#roots = roots;
    this.#ignore = ignore;
    try {
      for (const root of roots) {
        const isDir = fs.statSync(root).isDirectory();
        const w = fs.watch(root, { recursive: isDir && recursive, persistent: true }, (type, name) => {
          if (name === null || name === undefined) return;
          this.#onEvent(type, isDir ? join(root, String(name)) : root);
        });
        // A watched directory that disappears ends its events; Deno raises nothing.
        w.on("error", () => {});
        this.#watchers.push(w);
      }
    } catch (err) {
      for (const w of this.#watchers) w.close();
      throw mapError(err);
    }
    this.#updateRef();
  }

  #ignored(path: string): boolean {
    return this.#ignore.some((ig) => path === ig || path.startsWith(ig.endsWith(sep) ? ig : ig + sep));
  }

  #onEvent(type: string, path: string): void {
    if (this.#closed || this.#ignored(path)) return;
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(path, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    const now = Date.now();
    if (!st) {
      const prev = this.#seen.get(path);
      this.#seen.delete(path);
      if (type === "change") {
        this.#push(event("modify", [path]));
        return;
      }
      this.#removed = prev ? { path, ...prev, at: now } : undefined;
      this.#push(event("remove", [path]));
      return;
    }
    const seen: Seen = { ino: st.ino, mtimeMs: st.mtimeMs };
    const prev = this.#seen.get(path);
    this.#seen.set(path, seen);
    if (type === "change") {
      this.#push(event("modify", [path]));
      return;
    }
    if (prev && prev.ino === seen.ino) {
      this.#push(event("modify", [path]));
      return;
    }
    const removed = this.#removed;
    if (
      removed && removed.path !== path && now - removed.at <= MOVE_WINDOW_MS &&
      removed.ino === seen.ino && removed.mtimeMs === seen.mtimeMs
    ) {
      this.#removed = undefined;
      this.#push(event("rename", [path]));
      // Deno on Windows (ReadDirectoryChangesW) reports no (old, new) pair.
      if (!isWindows) this.#push(event("rename", [removed.path, path]));
      return;
    }
    if (isDarwin && !prev && st.birthtimeMs > 0 && st.birthtimeMs < this.#started) {
      this.#push(event("modify", [path]));
      return;
    }
    this.#push(event("create", [path]));
    // FSEvents folds a new file's write into its creation record and Bun
    // reports it once; Deno (notify) splits the flags into create + modify.
    if (isDarwin && st.isFile() && st.size > 0) this.#push(event("modify", [path]));
  }

  #push(e: FsEvent): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: e, done: false });
      this.#updateRef();
      return;
    }
    if (this.#overflowed) return;
    if (this.#queue.length >= QUEUE_CAPACITY) {
      this.#queue = [event("any", [...this.#roots], "rescan")];
      this.#overflowed = true;
      return;
    }
    this.#queue.push(e);
  }

  /** The event loop is held only while a `next()` waits and `unref()` was not called. */
  #updateRef(): void {
    const hold = !this.#closed && !this.#unrefed && this.#waiters.length > 0;
    for (const w of this.#watchers) {
      if (hold) w.ref();
      else w.unref();
    }
  }

  // Prototype order follows Deno's: unref, ref, next, return, close.
  unref(): void {
    this.#unrefed = true;
    this.#updateRef();
  }

  ref(): void {
    this.#unrefed = false;
    this.#updateRef();
  }

  next(): Promise<IteratorResult<FsEvent>> {
    if (this.#queue.length > 0) {
      const value = this.#queue.shift()!;
      if (value.flag === "rescan") this.#overflowed = false;
      return Promise.resolve({ value, done: false });
    }
    if (this.#closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
      this.#updateRef();
    });
  }

  return(value?: unknown): Promise<IteratorResult<FsEvent>> {
    this.close();
    return Promise.resolve({ value: value as undefined, done: true });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    for (const w of this.#watchers) w.close();
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const resolve of waiters) resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<FsEvent> {
    return this;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

function toList(value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

export function watchFs(paths: string | string[], options: WatchFsOptions = { recursive: true }): FsWatcher {
  const roots = toList(paths).map((p) => resolve(p));
  for (const root of roots) {
    if (!fs.existsSync(root)) {
      throw isWindows
        ? new Error("Input watch path is neither a file nor a directory")
        : new NotFound("No path was found.");
    }
  }
  const recursive = options?.recursive ?? true;
  const ignore = toList(options?.ignore).map((p) => resolve(p));
  return new FsWatcher(watcherKey, roots, !!recursive, ignore);
}
