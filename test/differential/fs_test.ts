// Core filesystem APIs: read/write, metadata, directories, links, temp
// files. Error cases compare the class and Deno's exact message.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
  errorShape,
} from "./_assert.ts";

const unix = Deno.build.os !== "windows";
const enc = new TextEncoder();

function withDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = Deno.realPathSync(await Deno.makeTempDir({ prefix: "buno_fs_" }));
    try {
      await fn(dir);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
}

Deno.test("writeFile/readFile round trip (sync and async, string and URL)", withDir(async (dir) => {
  const p = `${dir}/a.bin`;
  Deno.writeFileSync(p, new Uint8Array([1, 2, 3]));
  assertEquals([...Deno.readFileSync(p)], [1, 2, 3]);
  await Deno.writeFile(new URL(`file://${unix ? "" : "/"}${p.replaceAll("\\", "/")}`), new Uint8Array([4, 5]));
  assertEquals([...(await Deno.readFile(p))], [4, 5]);
  assert(Deno.readFileSync(p) instanceof Uint8Array);
}));

Deno.test("writeFile options: append, create, createNew", withDir(async (dir) => {
  const p = `${dir}/t.txt`;
  Deno.writeTextFileSync(p, "a");
  Deno.writeTextFileSync(p, "b", { append: true });
  await Deno.writeTextFile(p, "c", { append: true });
  assertStrictEquals(Deno.readTextFileSync(p), "abc");
  Deno.writeTextFileSync(p, "z");
  assertStrictEquals(Deno.readTextFileSync(p), "z", "truncates by default");
  assertEquals(errorShape(() => Deno.writeTextFileSync(p, "x", { createNew: true })), [
    "AlreadyExists",
    unix ? `File exists (os error 17): writefile '${p}'` : errorShape(() => Deno.writeTextFileSync(p, "x", { createNew: true }))[1],
  ]);
  const missing = `${dir}/missing.txt`;
  assertThrows(() => Deno.writeTextFileSync(missing, "x", { create: false }), Deno.errors.NotFound);
  await assertRejects(() => Deno.writeTextFile(missing, "x", { create: false }), Deno.errors.NotFound);
}));

Deno.test({ name: "writeFile mode is exact and applies to existing files", ignore: !unix }, withDir((dir) => {
  const p = `${dir}/m.txt`;
  Deno.writeTextFileSync(p, "x", { mode: 0o640 });
  assertStrictEquals(Deno.statSync(p).mode! & 0o777, 0o640);
  Deno.writeTextFileSync(p, "y", { mode: 0o604 });
  assertStrictEquals(Deno.statSync(p).mode! & 0o777, 0o604);
}));

Deno.test("writeFile accepts a ReadableStream", withDir(async (dir) => {
  const p = `${dir}/s.txt`;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode("he"));
      c.enqueue(enc.encode("llo"));
      c.close();
    },
  });
  await Deno.writeFile(p, stream);
  assertStrictEquals(Deno.readTextFileSync(p), "hello");
  await Deno.writeTextFile(p, ReadableStream.from(["a", "b"]));
  assertStrictEquals(Deno.readTextFileSync(p), "ab");
}));

Deno.test("readTextFile keeps a BOM and replaces invalid UTF-8", withDir(async (dir) => {
  const p = `${dir}/bom.txt`;
  Deno.writeFileSync(p, new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x62]));
  assertStrictEquals(Deno.readTextFileSync(p), "﻿a�b");
  assertStrictEquals(await Deno.readTextFile(p), "﻿a�b");
}));

Deno.test("aborted signals reject readFile and writeFile with the reason", withDir(async (dir) => {
  const p = `${dir}/x.txt`;
  Deno.writeTextFileSync(p, "x");
  const reason = new Error("stop");
  const signal = AbortSignal.abort(reason);
  assertStrictEquals(await assertRejects(() => Deno.readFile(p, { signal })), reason);
  assertStrictEquals(await assertRejects(() => Deno.writeTextFile(p, "y", { signal })), reason);
  assertStrictEquals(Deno.readTextFileSync(p), "x");
}));

Deno.test("read errors name the op and path", withDir(async (dir) => {
  const missing = `${dir}/nope`;
  if (unix) {
    assertEquals(errorShape(() => Deno.readFileSync(missing)), [
      "NotFound",
      `No such file or directory (os error 2): readfile '${missing}'`,
    ]);
    assertEquals(errorShape(() => Deno.readTextFileSync(dir)), [
      "IsADirectory",
      `Is a directory (os error 21): readfile '${dir}'`,
    ]);
  }
  await assertRejects(() => Deno.readFile(missing), Deno.errors.NotFound);
  const nul = unix ? "file name contained an unexpected NUL byte" : "strings passed to WinAPI cannot contain NULs";
  assertEquals(errorShape(() => Deno.statSync(`${dir}/a\0b`)), [
    "TypeError",
    `${nul}: stat '${dir}/a\0b'`,
  ]);
  assertEquals(errorShape(() => Deno.renameSync("a\0b", "c")), [
    "TypeError",
    `${nul}: rename 'a\0b' -> 'c'`,
  ]);
}));

Deno.test("stat/lstat FileInfo keys and values", withDir(async (dir) => {
  const p = `${dir}/f.txt`;
  Deno.writeTextFileSync(p, "hello");
  const info = Deno.statSync(p);
  assertEquals(Object.keys(info), [
    "isFile", "isDirectory", "isSymlink", "size", "mtime", "atime", "birthtime", "ctime", "dev", "ino",
    "mode", "nlink", "uid", "gid", "rdev", "blksize", "blocks", "isBlockDevice", "isCharDevice", "isFifo",
    "isSocket",
  ]);
  assertEquals([info.isFile, info.isDirectory, info.isSymlink, info.size], [true, false, false, 5]);
  assert(info.mtime instanceof Date && info.atime instanceof Date);
  const d = await Deno.stat(dir);
  assertEquals([d.isFile, d.isDirectory], [false, true]);
  if (unix) {
    assertEquals([info.isBlockDevice, info.isCharDevice, info.isFifo, info.isSocket], [false, false, false, false]);
    assertStrictEquals(info.nlink, 1);
    const link = `${dir}/l`;
    Deno.symlinkSync(p, link);
    assertEquals([Deno.lstatSync(link).isSymlink, Deno.statSync(link).isSymlink], [true, false]);
    assertStrictEquals((await Deno.lstat(link)).isSymlink, true);
  }
}));

Deno.test({ name: "chmod, chown(null), utime, truncate", ignore: !unix }, withDir(async (dir) => {
  const p = `${dir}/f.txt`;
  Deno.writeTextFileSync(p, "hello world");
  Deno.chmodSync(p, 0o600);
  assertStrictEquals(Deno.statSync(p).mode! & 0o777, 0o600);
  await Deno.chmod(p, 0o644);
  assertStrictEquals(Deno.statSync(p).mode! & 0o777, 0o644);
  Deno.chownSync(p, null, null);
  await Deno.chown(p, Deno.uid(), null);
  Deno.utimeSync(p, 1000, new Date(2_000_000));
  const st = Deno.statSync(p);
  assertEquals([st.atime!.getTime(), st.mtime!.getTime()], [1_000_000, 2_000_000]);
  await Deno.utime(p, new Date(5000), 6);
  assertStrictEquals(Deno.statSync(p).mtime!.getTime(), 6000);
  Deno.truncateSync(p, 5);
  assertStrictEquals(Deno.readTextFileSync(p), "hello");
  await Deno.truncate(p);
  assertStrictEquals(Deno.statSync(p).size, 0);
  Deno.truncateSync(p, 3);
  assertEquals([...Deno.readFileSync(p)], [0, 0, 0]);
}));

Deno.test("mkdir, remove, rename", withDir(async (dir) => {
  const a = `${dir}/a`;
  Deno.mkdirSync(a);
  assertThrows(() => Deno.mkdirSync(a), Deno.errors.AlreadyExists);
  Deno.mkdirSync(a, { recursive: true });
  await Deno.mkdir(`${a}/b/c`, { recursive: true });
  assert(Deno.statSync(`${a}/b/c`).isDirectory);
  Deno.writeTextFileSync(`${a}/b/c/f`, "");
  const [cls] = errorShape(() => Deno.removeSync(a));
  assertStrictEquals(cls, "Error", "non-empty directory without recursive is a plain Error");
  assertThrows(() => Deno.removeSync(`${dir}/missing`), Deno.errors.NotFound);
  await assertRejects(() => Deno.remove(`${dir}/missing`), Deno.errors.NotFound);
  Deno.renameSync(`${a}/b/c/f`, `${a}/g`);
  await Deno.rename(`${a}/g`, `${a}/h`);
  assert(Deno.statSync(`${a}/h`).isFile);
  await Deno.remove(a, { recursive: true });
  assertThrows(() => Deno.statSync(a), Deno.errors.NotFound);
  Deno.mkdirSync(`${dir}/empty`);
  Deno.removeSync(`${dir}/empty`);
}));

Deno.test("rename errors name both paths", withDir((dir) => {
  if (!unix) return;
  const from = `${dir}/missing`;
  const to = `${dir}/dest`;
  assertEquals(errorShape(() => Deno.renameSync(from, to)), [
    "NotFound",
    `No such file or directory (os error 2): rename '${from}' -> '${to}'`,
  ]);
}));

// Windows: MoveFileExW alone refuses these with "Access is denied"; Deno
// (Rust's std::fs::rename) falls back to a POSIX-semantics rename.
Deno.test("rename replaces an open target and survives racing writers", withDir(async (dir) => {
  const target = `${dir}/state.json`;
  Deno.writeTextFileSync(target, "old");
  const reader = Deno.openSync(target, { read: true });
  try {
    Deno.writeTextFileSync(`${dir}/a.tmp`, "new");
    Deno.renameSync(`${dir}/a.tmp`, target);
    assertStrictEquals(Deno.readTextFileSync(target), "new");
  } finally {
    reader.close();
  }
  // Write-temp-then-rename from eight concurrent writers, as atomic writes do.
  for (let round = 0; round < 10; round++) {
    await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const tmp = `${dir}/.w${round}-${i}.tmp`;
      await Deno.writeTextFile(tmp, JSON.stringify({ i }));
      await Deno.rename(tmp, target);
    }));
    assertEquals(typeof JSON.parse(Deno.readTextFileSync(target)).i, "number");
  }
  assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["state.json"]);
  // A read-only target is still refused on Windows, by both.
  if (!unix) {
    Deno.chmodSync(target, 0o444);
    Deno.writeTextFileSync(`${dir}/b.tmp`, "x");
    assertEquals(errorShape(() => Deno.renameSync(`${dir}/b.tmp`, target))[0], "PermissionDenied");
    Deno.chmodSync(target, 0o666);
    Deno.removeSync(`${dir}/b.tmp`);
  }
}));

Deno.test("copyFile copies, rejects directories and copying onto itself", withDir(async (dir) => {
  const a = `${dir}/a.txt`;
  Deno.writeTextFileSync(a, "data");
  Deno.copyFileSync(a, `${dir}/b.txt`);
  await Deno.copyFile(a, `${dir}/c.txt`);
  assertStrictEquals(Deno.readTextFileSync(`${dir}/c.txt`), "data");
  const fromDir = errorShape(() => Deno.copyFileSync(dir, `${dir}/d`));
  assertEquals(
    fromDir,
    Deno.build.os === "windows"
      ? ["PermissionDenied", `Access is denied. (os error 5): copy '${dir}' -> '${dir}/d'`]
      : Deno.build.os === "darwin"
      ? ["IsADirectory", `Is a directory (os error 21): copy '${dir}' -> '${dir}/d'`]
      : ["TypeError", `the source path is neither a regular file nor a symlink to a regular file: copy '${dir}' -> '${dir}/d'`],
  );
  // Deno's macOS copy creates the destination before reading the directory.
  const created = (() => {
    try {
      return Deno.statSync(`${dir}/d`).isFile;
    } catch {
      return false;
    }
  })();
  assertStrictEquals(created, Deno.build.os === "darwin");
  assertEquals(errorShape(() => Deno.copyFileSync(a, a)), [
    "TypeError",
    `Source and destination paths refer to the same file: copy '${a}' -> '${a}'`,
  ]);
  assertStrictEquals(Deno.readTextFileSync(a), "data");
}));

Deno.test("readDir and readDirSync entries", withDir(async (dir) => {
  Deno.writeTextFileSync(`${dir}/f`, "");
  Deno.mkdirSync(`${dir}/d`);
  const sync = [...Deno.readDirSync(dir)].sort((a, b) => a.name.localeCompare(b.name));
  assertStrictEquals(Object.getPrototypeOf(sync[0]), null, "entries have a null prototype");
  assertEquals(sync.map((e) => ({ ...e })), [
    { name: "d", isFile: false, isDirectory: true, isSymlink: false },
    { name: "f", isFile: true, isDirectory: false, isSymlink: false },
  ]);
  const names: string[] = [];
  for await (const e of Deno.readDir(dir)) names.push(e.name);
  assertEquals(names.sort(), ["d", "f"]);
  assertThrows(() => Deno.readDirSync(`${dir}/f`), Deno.errors.NotADirectory);
  const it = Deno.readDir(`${dir}/f`)[Symbol.asyncIterator]();
  await assertRejects(() => it.next(), Deno.errors.NotADirectory);
}));

Deno.test({ name: "link, symlink, readLink, realPath", ignore: !unix }, withDir(async (dir) => {
  const target = `${dir}/t.txt`;
  Deno.writeTextFileSync(target, "x");
  Deno.linkSync(target, `${dir}/hard`);
  assertStrictEquals(Deno.statSync(target).nlink, 2);
  await Deno.link(target, `${dir}/hard2`);
  Deno.symlinkSync("t.txt", `${dir}/rel`);
  await Deno.symlink(target, `${dir}/abs`);
  assertStrictEquals(Deno.readLinkSync(`${dir}/rel`), "t.txt");
  assertStrictEquals(await Deno.readLink(`${dir}/abs`), target);
  assertStrictEquals(Deno.realPathSync(`${dir}/rel`), target);
  assertStrictEquals(await Deno.realPath(`${dir}/./abs`), target);
  assertEquals(errorShape(() => Deno.symlinkSync(target, `${dir}/rel`)), [
    "AlreadyExists",
    `File exists (os error 17): symlink '${target}' -> '${dir}/rel'`,
  ]);
  assertEquals(errorShape(() => Deno.readLinkSync(target)), [
    "TypeError",
    `Invalid argument (os error 22): readlink '${target}'`,
  ]);
}));

Deno.test("makeTempDir/makeTempFile names, modes, and validation", withDir(async (dir) => {
  const d = Deno.makeTempDirSync({ dir, prefix: "pre_", suffix: "_suf" });
  // A random u64 in hex, unpadded (usually 16 digits).
  assert(/\/pre_[0-9a-f]{1,16}_suf$/.test(d.replaceAll("\\", "/")), d);
  const f = await Deno.makeTempFile({ dir, prefix: "x" });
  assert(/\/x[0-9a-f]{1,16}$/.test(f.replaceAll("\\", "/")), f);
  assertStrictEquals(Deno.statSync(f).size, 0);
  if (unix) {
    assertStrictEquals(Deno.statSync(d).mode! & 0o777, 0o700);
    assertStrictEquals(Deno.statSync(f).mode! & 0o777, 0o600);
  }
  assertEquals(errorShape(() => Deno.makeTempFileSync({ dir, prefix: "a/b" })), [
    "Error",
    'Invalid character in prefix or suffix: "/"',
  ]);
  assertEquals(errorShape(() => Deno.makeTempDirSync({ dir, suffix: "\x01" })), [
    "Error",
    'Invalid control character in prefix or suffix: "\\u{1}"',
  ]);
  const missing = `${dir}/missing`;
  if (unix) {
    const [cls, msg] = errorShape(() => Deno.makeTempDirSync({ dir: missing }));
    assertStrictEquals(cls, "NotFound");
    assert(msg.startsWith("No such file or directory (os error 2): tmpdir"), msg);
  }
}));
