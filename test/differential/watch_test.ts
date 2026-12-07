// Deno.watchFs: create/modify/remove/rename detection, event shape, the
// `ignore` option, queue overflow, closing, and disposal. Event sequences
// are compared as the subset both runtimes report: Deno also emits
// `access` after a write, which buno does not reproduce.

import { assert, assertEquals, assertStrictEquals, assertThrows } from "./_assert.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const windows = Deno.build.os === "windows";
// macOS FSEvents coalesces and reorders events, and Deno 2.9.8 itself does
// not produce these exact sequences there (CI run 47865171267): a modify
// can arrive as `create`, a rename repeats `remove`, a new file in a new
// directory is reported on the directory. Those cases run elsewhere only.
const fsevents = Deno.build.os === "darwin";
/** A path under `dir` as both runtimes report it (native separators). */
const at = (dir: string, ...parts: string[]) => [dir, ...parts].join(windows ? "\\" : "/");
/** Drops the `modify` Windows reports right after a new file's `create`. */
const withoutCreateModify = (events: [string, string[]][]) =>
  events.filter((e, i) => !(windows && e[0] === "modify" && events[i - 1]?.[0] === "create" && events[i - 1]![1][0] === e[1][0]));

function withDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = Deno.realPathSync(await Deno.makeTempDir({ prefix: "buno_watch_" }));
    await delay(100);
    try {
      await fn(dir);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
}

/** Collects events until `until` matches one (or the deadline passes), ignoring `access`. */
async function collect(
  watcher: Deno.FsWatcher,
  until: (e: Deno.FsEvent) => boolean,
  ms = 5000,
): Promise<[string, string[]][]> {
  const out: [string, string[]][] = [];
  const timer = setTimeout(() => watcher.close(), ms);
  for await (const e of watcher) {
    if (e.kind !== "access") out.push([e.kind, e.paths]);
    if (until(e)) break;
  }
  clearTimeout(timer);
  return out;
}

Deno.test({ name: "a missing path throws NotFound", ignore: windows }, () => {
  assertThrows(() => Deno.watchFs("buno-definitely-missing.file"), Deno.errors.NotFound, "No path was found.");
  assertThrows(() => Deno.watchFs([".", "buno-missing-2"]), Deno.errors.NotFound, "No path was found.");
});

Deno.test("event shape and creating, modifying, removing a file", withDir(async (dir) => {
  using watcher = Deno.watchFs(dir);
  const file = at(dir, "a.txt");
  const events: Deno.FsEvent[] = [];
  const done = (async () => {
    const timer = setTimeout(() => watcher.close(), 5000);
    for await (const e of watcher) {
      events.push(e);
      if (e.kind === "remove") break;
    }
    clearTimeout(timer);
  })();
  Deno.writeTextFileSync(file, "one");
  await delay(150);
  Deno.writeTextFileSync(file, "two", { append: true });
  await delay(150);
  Deno.removeSync(file);
  await done;
  const first = events[0]!;
  assertEquals(Object.keys(first), ["kind", "paths", "flag"]);
  assertStrictEquals(first.flag, null);
  assertStrictEquals(Object.getPrototypeOf(first), null);
  const kinds = events.filter((e) => e.kind !== "access").map((e) => e.kind);
  assertStrictEquals(kinds[0], "create");
  assert(kinds.includes("modify"), `a modify among ${kinds}`);
  assertStrictEquals(kinds.at(-1), "remove");
  for (const e of events) assertEquals(e.paths, [file]);
}));

Deno.test("nested directories are watched recursively by default", withDir(async (dir) => {
  Deno.mkdirSync(at(dir, "sub"));
  await delay(100);
  using watcher = Deno.watchFs(dir);
  const p = collect(watcher, (e) => e.paths[0] === at(dir, "sub", "n.txt"));
  Deno.writeTextFileSync(at(dir, "sub", "n.txt"), "x");
  const events = await p;
  assertEquals(events[0], ["create", [at(dir, "sub", "n.txt")]]);
}));

Deno.test("recursive: false ignores nested entries", withDir(async (dir) => {
  Deno.mkdirSync(at(dir, "sub"));
  await delay(100);
  using watcher = Deno.watchFs(dir, { recursive: false });
  const p = collect(watcher, (e) => e.paths[0] === at(dir, "top.txt"));
  Deno.writeTextFileSync(at(dir, "sub", "deep.txt"), "x");
  await delay(100);
  Deno.writeTextFileSync(at(dir, "top.txt"), "x");
  const events = await p;
  assertEquals(withoutCreateModify(events), [["create", [at(dir, "top.txt")]]]);
}));

Deno.test({ name: "renaming reports remove, then rename (new) and rename (old, new)", ignore: fsevents }, withDir(async (dir) => {
  using watcher = Deno.watchFs(dir);
  const a = at(dir, "a.txt");
  const b = at(dir, "b.txt");
  // Windows reports no (old, new) pair: the move ends with rename (new).
  const p = collect(watcher, (e) => e.kind === "rename" && (windows ? e.paths[0] === b : e.paths.length === 2));
  Deno.writeTextFileSync(a, "hello");
  await delay(150);
  Deno.renameSync(a, b);
  const events = await p;
  if (windows) assertEquals(events.slice(-2), [["remove", [a]], ["rename", [b]]]);
  else assertEquals(events.slice(-3), [["remove", [a]], ["rename", [b]], ["rename", [a, b]]]);
}));

Deno.test({ name: "a relative path reports absolute paths", ignore: fsevents }, withDir(async (dir) => {
  Deno.mkdirSync(at(dir, "sub"));
  const cwd = Deno.cwd();
  Deno.chdir(dir);
  try {
    using watcher = Deno.watchFs("./sub");
    const p = collect(watcher, (e) => e.paths[0]!.endsWith("f.txt"));
    Deno.writeTextFileSync(at(dir, "sub", "f.txt"), "1");
    const events = await p;
    assertEquals(events[0], ["create", [at(dir, "sub", "f.txt")]]);
  } finally {
    Deno.chdir(cwd);
  }
}));

Deno.test({ name: "watching a single file reports its modification and removal", ignore: fsevents }, withDir(async (dir) => {
  const file = at(dir, "single.txt");
  Deno.writeTextFileSync(file, "1");
  await delay(100);
  using watcher = Deno.watchFs(file);
  const p = collect(watcher, (e) => e.kind === "remove");
  Deno.writeTextFileSync(file, "22");
  await delay(150);
  Deno.removeSync(file);
  const events = await p;
  assertEquals(events[0], ["modify", [file]]);
  assertEquals(events.at(-1), ["remove", [file]]);
}));

Deno.test("ignore drops events under the ignored directory", withDir(async (dir) => {
  Deno.mkdirSync(at(dir, "ignored"));
  await delay(100);
  using watcher = Deno.watchFs(dir, { ignore: at(dir, "ignored") });
  const p = collect(watcher, (e) => e.paths[0] === at(dir, "real.txt"));
  Deno.writeTextFileSync(at(dir, "ignored", "skip.txt"), "x");
  await delay(100);
  Deno.writeTextFileSync(at(dir, "real.txt"), "x");
  const events = await p;
  assertEquals(withoutCreateModify(events), [["create", [at(dir, "real.txt")]]]);
}));

// Windows: Deno reports the overflow (ReadDirectoryChangesW's buffer) as a
// rescan; Bun's fs.watch delivers fewer events and no overflow signal, so
// buno's queue never fills (CI run 47866886255). A known gap.
Deno.test({ name: "an overflowing queue collapses into one rescan event", ignore: windows }, withDir(async (dir) => {
  using watcher = Deno.watchFs(dir);
  for (let i = 0; i < 1500; i++) Deno.writeFileSync(`${dir}/f${i}.txt`, new Uint8Array([1]));
  await delay(1500);
  const it = watcher[Symbol.asyncIterator]();
  const first = await it.next();
  assertStrictEquals(first.done, false);
  assertEquals({ ...first.value }, { kind: "any", paths: [dir], flag: "rescan" });
  // Events after the rescan was read are delivered again.
  const next = it.next();
  Deno.writeTextFileSync(at(dir, "late.txt"), "x");
  assertEquals({ ...(await next).value }, { kind: "create", paths: [at(dir, "late.txt")], flag: null });
}));

Deno.test("close() ends pending and later next() calls; it is idempotent", withDir(async (dir) => {
  const watcher = Deno.watchFs(dir);
  const it = watcher[Symbol.asyncIterator]();
  assertStrictEquals(it, watcher as unknown);
  const pending = it.next();
  watcher.close();
  watcher.close();
  assertEquals(await pending, { value: undefined, done: true });
  assertEquals(await it.next(), { value: undefined, done: true });
  assertEquals(await it.return!(), { value: undefined, done: true });
}));

Deno.test("return() closes the watcher; using disposes it", withDir(async (dir) => {
  const watcher = Deno.watchFs(dir);
  const pending = watcher[Symbol.asyncIterator]().next();
  assertEquals(await watcher.return!(), { value: undefined, done: true });
  assertEquals(await pending, { value: undefined, done: true });
  let next: Promise<IteratorResult<Deno.FsEvent>>;
  {
    using w = Deno.watchFs(dir);
    next = w[Symbol.asyncIterator]().next();
  }
  assertEquals(await next, { value: undefined, done: true });
}));

Deno.test("FsWatcher prototype", withDir((dir) => {
  using watcher = Deno.watchFs(dir);
  const proto = Object.getPrototypeOf(watcher);
  assertEquals(Object.getOwnPropertyNames(proto), ["constructor", "unref", "ref", "next", "return", "close"]);
  assertEquals(Object.getOwnPropertySymbols(proto), [Symbol.asyncIterator, Symbol.dispose]);
  assertStrictEquals(proto.constructor.name, "FsWatcher");
  assertEquals(Object.keys(watcher), []);
  return Promise.resolve();
}));
