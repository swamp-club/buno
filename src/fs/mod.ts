/** Re-exports every filesystem function and class. */

export * from "./read_write.ts";
export * from "./metadata.ts";
export * from "./dir.ts";
export * from "./links.ts";
export * from "./temp.ts";
export { create, createSync, FsFile, open, openSync, SeekMode } from "./file.ts";
export { FsWatcher, watchFs } from "./watch.ts";
export type { FsEvent, FsEventKind, WatchFsOptions } from "./watch.ts";
export type { OpenOptions } from "./_util.ts";
