// Deno.FsFile, open/create, SeekMode: cursor, seek, append, EOF, streams,
// close and dispose semantics.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
  errorShape,
} from "./_assert.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function tempFile(content = ""): Promise<string> {
  const p = await Deno.makeTempFile({ prefix: "buno_fsfile_" });
  await Deno.writeTextFile(p, content);
  return p;
}

Deno.test("SeekMode values", () => {
  assertEquals([Deno.SeekMode.Start, Deno.SeekMode.Current, Deno.SeekMode.End], [0, 1, 2]);
});

Deno.test("open returns an FsFile; default is read-only", async () => {
  const p = await tempFile("abc");
  try {
    using f = await Deno.open(p);
    assert(f instanceof Deno.FsFile);
    assertStrictEquals(typeof f[Symbol.dispose], "function");
    await assertRejects(() => f.write(enc.encode("x")));
    assertStrictEquals(Deno.readTextFileSync(p), "abc");
  } finally {
    Deno.removeSync(p);
  }
});

/** `[class, message, code]` of what `fn` throws or rejects with. */
async function errorDetail(fn: () => unknown): Promise<[string, string, string | undefined]> {
  try {
    await fn();
  } catch (err) {
    const e = err as Error & { code?: string };
    return [e.constructor.name, e.message, e.code];
  }
  throw new Error("expected function to throw");
}

// Deno raises the OS error as-is: EBADF has no Deno.errors class, and on
// Windows ReadFile/WriteFile/SetFileInformationByHandle fail with
// ERROR_ACCESS_DENIED (which libuv reports to Bun as EBADF for reads and writes).
Deno.test("reading or writing a file opened without that access rejects with the OS error", async () => {
  const windows = Deno.build.os === "windows";
  const denied = windows
    ? ["PermissionDenied", "Access is denied. (os error 5)", "EPERM"]
    : ["Error", "Bad file descriptor (os error 9)", "EBADF"];
  const p = await tempFile("abc");
  try {
    {
      using f = Deno.openSync(p, { read: true });
      const x = enc.encode("x");
      assertEquals(await errorDetail(() => f.write(x)), denied);
      assertEquals(await errorDetail(() => f.writeSync(x)), denied);
      assertEquals(
        await errorDetail(() => f.truncate(1)),
        windows ? denied : ["TypeError", "Invalid argument (os error 22)", "EINVAL"],
      );
    }
    {
      using f = Deno.openSync(p, { write: true });
      const buf = new Uint8Array(4);
      assertEquals(await errorDetail(() => f.read(buf)), denied);
      assertEquals(await errorDetail(() => f.readSync(buf)), denied);
    }
    assertStrictEquals(Deno.readTextFileSync(p), "abc");
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("read returns null at EOF and 0 for an empty buffer", async () => {
  const p = await tempFile("hello");
  try {
    using f = Deno.openSync(p);
    assertStrictEquals(f.readSync(new Uint8Array(0)), 0);
    const buf = new Uint8Array(3);
    assertStrictEquals(f.readSync(buf), 3);
    assertStrictEquals(dec.decode(buf), "hel");
    assertStrictEquals(await f.read(buf), 2);
    assertStrictEquals(dec.decode(buf.subarray(0, 2)), "lo");
    assertStrictEquals(await f.read(buf), null);
    assertStrictEquals(f.readSync(buf), null);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("seek: Start, Current, End, and errors", async () => {
  const p = await tempFile("0123456789");
  try {
    using f = await Deno.open(p, { read: true, write: true });
    assertStrictEquals(await f.seek(2, Deno.SeekMode.Start), 2);
    assertStrictEquals(f.seekSync(3, Deno.SeekMode.Current), 5);
    assertStrictEquals(await f.seek(-1, Deno.SeekMode.End), 9);
    const one = new Uint8Array(1);
    await f.read(one);
    assertStrictEquals(dec.decode(one), "9");
    assertStrictEquals(f.seekSync(20, Deno.SeekMode.Start), 20, "seeking past the end is allowed");
    assertEquals(
      errorShape(() => f.seekSync(-1, Deno.SeekMode.Start)),
      Deno.build.os === "windows"
        ? ["Error", "An attempt was made to move the file pointer before the beginning of the file. (os error 131)"]
        : ["TypeError", "Invalid argument (os error 22)"],
    );
    assertEquals(errorShape(() => f.seekSync(0, 7 as Deno.SeekMode)), ["TypeError", "Invalid seek mode: 7"]);
    assertStrictEquals(await f.seek(BigInt(1), Deno.SeekMode.Start), 1);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("write advances the cursor; append always writes at the end", async () => {
  const p = await tempFile("abc");
  try {
    {
      using f = Deno.openSync(p, { write: true });
      assertStrictEquals(f.writeSync(enc.encode("X")), 1);
      assertStrictEquals(await f.write(enc.encode("Y")), 1);
    }
    assertStrictEquals(Deno.readTextFileSync(p), "XYc");
    {
      using f = await Deno.open(p, { append: true });
      await f.write(enc.encode("1"));
      f.seekSync(0, Deno.SeekMode.Start);
      f.writeSync(enc.encode("2"));
    }
    assertStrictEquals(Deno.readTextFileSync(p), "XYc12");
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("open option validation", async () => {
  const p = await tempFile();
  try {
    assertEquals(errorShape(() => Deno.openSync(p, {})), ["Error", "'options' requires at least one option to be true"]);
    assertEquals(errorShape(() => Deno.openSync(p, { read: true, create: true })), [
      "Error",
      "'create' or 'createNew' options require 'write' or 'append' to be true",
    ]);
    assertThrows(() => Deno.openSync(p, { write: true, createNew: true }), Deno.errors.AlreadyExists);
    assertThrows(() => Deno.openSync(`${p}.missing`), Deno.errors.NotFound);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("create truncates and is read/write", async () => {
  const p = await tempFile("old content");
  try {
    using f = await Deno.create(p);
    f.writeSync(enc.encode("new"));
    f.seekSync(0, Deno.SeekMode.Start);
    const buf = new Uint8Array(10);
    assertStrictEquals(f.readSync(buf), 3);
    assertStrictEquals(Deno.readTextFileSync(p), "new");
    using g = Deno.createSync(p);
    assertStrictEquals(g.statSync().size, 0);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("stat, truncate, sync on an open file", async () => {
  const p = await tempFile("hello world");
  try {
    using f = await Deno.open(p, { read: true, write: true });
    const st = await f.stat();
    assertEquals([st.isFile, st.size], [true, 11]);
    await f.truncate(5);
    assertStrictEquals(f.statSync().size, 5);
    f.truncateSync();
    assertStrictEquals(f.statSync().size, 0);
    await f.sync();
    f.syncSync();
    await f.syncData();
    f.syncDataSync();
    await f.utime(1, 2);
    assertStrictEquals(f.statSync().mtime!.getTime(), 2000);
    assertStrictEquals(f.isTerminal(), false);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("close twice and use after close throw BadResource", async () => {
  const p = await tempFile("x");
  try {
    const f = Deno.openSync(p);
    f.close();
    assertEquals(errorShape(() => f.close()), ["BadResource", "Bad resource ID"]);
    assertThrows(() => f.readSync(new Uint8Array(1)), Deno.errors.BadResource);
    await assertRejects(() => f.read(new Uint8Array(1)), Deno.errors.BadResource);
    // Disposing an already closed file is silent.
    f[Symbol.dispose]();
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("using closes the file", async () => {
  const p = await tempFile("x");
  let file: Deno.FsFile;
  try {
    {
      using f = Deno.openSync(p);
      file = f;
    }
    assertThrows(() => file.readSync(new Uint8Array(1)), Deno.errors.BadResource);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("readable streams the rest of the file and closes it", async () => {
  const p = await tempFile("stream me");
  try {
    const f = await Deno.open(p);
    f.seekSync(7, Deno.SeekMode.Start);
    const text = await new Response(f.readable).text();
    assertStrictEquals(text, "me");
    assertThrows(() => f.close(), Deno.errors.BadResource);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("writable writes all chunks and closes the file", async () => {
  const p = await tempFile();
  try {
    const f = await Deno.open(p, { write: true, truncate: true });
    await ReadableStream.from([enc.encode("a"), enc.encode("bc")]).pipeTo(f.writable);
    assertStrictEquals(Deno.readTextFileSync(p), "abc");
    assertThrows(() => f.close(), Deno.errors.BadResource);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("closing under a readable stream reports a closed resource", async () => {
  const p = await tempFile("abc");
  try {
    const f = await Deno.open(p);
    const reader = f.readable.getReader();
    f.close();
    await assertRejects(() => reader.read(), Deno.errors.BadResource, "The stream's underlying resource was closed or consumed");
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("close lets an unawaited write finish", async () => {
  const p = await tempFile("0123456789");
  try {
    const f = await Deno.open(p, { read: true, write: true });
    const w = f.write(enc.encode("AAAA"));
    f.close();
    assertStrictEquals(await w, 4);
    assertStrictEquals(Deno.readTextFileSync(p), "AAAA456789");
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("close cancels an unawaited read", async () => {
  const p = await tempFile("0123456789");
  try {
    // Deno runs the read on its thread pool, so it races close(): on Linux
    // and macOS close() nearly always wins (the read loses about 1 in 2,000
    // locally), on Windows the read nearly always does (5 of 5 on CI, run
    // 47869614623). buno always cancels. A read that won must have read;
    // off Windows, one of five attempts must cancel.
    let cancelled = false;
    for (let attempt = 0; attempt < 5 && !cancelled; attempt++) {
      const f = await Deno.open(p);
      const r = f.read(new Uint8Array(4));
      f.close();
      try {
        assertStrictEquals(await r, 4, "a read that won the race");
      } catch (err) {
        if (!(err instanceof Deno.errors.Interrupted)) throw err;
        assertStrictEquals(err.message, "operation canceled");
        cancelled = true;
      }
    }
    if (Deno.build.os !== "windows") assert(cancelled, "close cancels an unawaited read");
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test("truncate drops a fraction; NaN and negatives truncate to 0", async () => {
  const p = await tempFile();
  try {
    const sizes: number[] = [];
    for (const len of [1.9, 3.2, NaN, -0.5]) {
      Deno.writeTextFileSync(p, "0123456789");
      Deno.truncateSync(p, len);
      sizes.push(Deno.statSync(p).size);
      Deno.writeTextFileSync(p, "0123456789");
      await Deno.truncate(p, len);
      sizes.push(Deno.statSync(p).size);
      Deno.writeTextFileSync(p, "0123456789");
      using f = Deno.openSync(p, { write: true });
      f.truncateSync(len);
      sizes.push(f.statSync().size);
      await f.truncate(9);
      await f.truncate(len);
      sizes.push(f.statSync().size);
    }
    assertEquals(sizes, [1, 1, 1, 1, 3, 3, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
  } finally {
    Deno.removeSync(p);
  }
});

Deno.test({ name: "setRaw on a file that is not a terminal", ignore: Deno.build.os === "windows" }, async () => {
  const p = await tempFile();
  try {
    using f = await Deno.open(p);
    assertStrictEquals(f.isTerminal(), false);
    const err = assertThrows(() => f.setRaw(true), Deno.errors.BadResource) as Error;
    assert(err.message.startsWith("ENOTTY: "), err.message);
  } finally {
    Deno.removeSync(p);
  }
});
