// FsFile advisory locks: same-process descriptor conflicts, cross-process
// contention (shared vs exclusive, blocking vs try), release on close, and
// errors on a closed file.

import { assert, assertEquals, assertRejects, assertStrictEquals, assertThrows } from "./_assert.ts";
import { spawnScript } from "./_child.ts";

function withFile(fn: (path: string) => void | Promise<void>) {
  return async () => {
    const dir = await Deno.makeTempDir({ prefix: "buno_lock_" });
    const path = `${dir}/target.txt`;
    await Deno.writeTextFile(path, "data");
    try {
      await fn(path);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
}

// Holds a lock on Deno.args[0] (exclusive when Deno.args[1] is "ex") until it
// reads a line, or for Deno.args[2] ms when given; exits without unlocking
// when told "exit".
const HOLDER = `
const file = Deno.openSync(Deno.args[0], { read: true, write: true });
file.lockSync(Deno.args[1] === "ex");
console.log("locked");
const enc = new TextEncoder();
if (Deno.args[2]) {
  await new Promise((r) => setTimeout(r, Number(Deno.args[2])));
  file.unlockSync();
  Deno.stdout.writeSync(enc.encode("unlocked\\n"));
} else {
  const buf = new Uint8Array(16);
  const n = Deno.stdin.readSync(buf) ?? 0;
  const cmd = new TextDecoder().decode(buf.subarray(0, n)).trim();
  if (cmd === "exit") Deno.exit(0);
  file.unlockSync();
  Deno.stdout.writeSync(enc.encode("unlocked\\n"));
}
`;

Deno.test("two descriptors in one process conflict; shared locks coexist", withFile((path) => {
  const a = Deno.openSync(path, { read: true, write: true });
  const b = Deno.openSync(path, { read: true });
  const c = Deno.openSync(path, { read: true });
  try {
    a.lockSync(true);
    assertStrictEquals(b.tryLockSync(true), false);
    assertStrictEquals(b.tryLockSync(false), false);
    a.unlockSync();
    assertStrictEquals(b.tryLockSync(false), true);
    assertStrictEquals(c.tryLockSync(), true, "default is shared");
    assertStrictEquals(a.tryLockSync(true), false);
    b.unlockSync();
    c.unlockSync();
    assertStrictEquals(a.tryLockSync(true), true);
    a.unlockSync();
  } finally {
    a.close();
    b.close();
    c.close();
  }
}));

Deno.test("relocking converts; unlocking twice is fine; lengths are 0", withFile((path) => {
  const a = Deno.openSync(path, { read: true, write: true });
  const b = Deno.openSync(path, { read: true });
  try {
    a.lockSync(true);
    a.lockSync(false);
    // POSIX flock converts the lock; Windows LockFileEx stacks it, so the
    // handle still holds its exclusive lock.
    const windows = Deno.build.os === "windows";
    assertStrictEquals(b.tryLockSync(false), !windows, "downgraded to shared");
    if (!windows) b.unlockSync();
    a.unlockSync();
    if (windows) assertStrictEquals(b.tryLockSync(true), true, "unlock releases both locks");
    b.unlockSync();
    // Unlocking again is a no-op with flock; Windows reports ERROR_NOT_LOCKED.
    if (windows) assertThrows(() => a.unlockSync(), Error, "The segment is already unlocked. (os error 158)");
    else a.unlockSync();
    assertEquals(
      [a.lock.length, a.lockSync.length, a.tryLock.length, a.tryLockSync.length, a.unlock.length, a.unlockSync.length],
      [0, 0, 0, 0, 0, 0],
    );
  } finally {
    a.close();
    b.close();
  }
}));

Deno.test("async lock waits for a same-process holder, then acquires", withFile(async (path) => {
  const a = await Deno.open(path, { read: true, write: true });
  const b = await Deno.open(path, { read: true });
  try {
    assertStrictEquals(await a.tryLock(true), true);
    let acquired = false;
    const pending = b.lock(true).then(() => {
      acquired = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    assertStrictEquals(acquired, false);
    await a.unlock();
    await pending;
    assertStrictEquals(acquired, true);
    assertStrictEquals(await a.tryLock(false), false);
    await b.unlock();
  } finally {
    a.close();
    b.close();
  }
}));

Deno.test("a sync call after a waiting lock() does not wait for the lock", withFile(async (path) => {
  const a = Deno.openSync(path, { read: true, write: true });
  const b = Deno.openSync(path, { read: true });
  try {
    a.lockSync(true);
    let acquired = false;
    const pending = b.lock(true).then(() => {
      acquired = true;
    });
    // Called before the queued lock() starts: it must not block on a's lock.
    assertStrictEquals(b.statSync().isFile, true);
    assertStrictEquals(acquired, false);
    a.unlockSync();
    await pending;
    assertStrictEquals(acquired, true);
    assertStrictEquals(a.tryLockSync(false), false);
    b.unlockSync();
  } finally {
    a.close();
    b.close();
  }
}));

Deno.test("closing a file releases its lock", withFile((path) => {
  const a = Deno.openSync(path, { read: true, write: true });
  const b = Deno.openSync(path, { read: true });
  a.lockSync(true);
  assertStrictEquals(b.tryLockSync(true), false);
  a.close();
  assertStrictEquals(b.tryLockSync(true), true);
  b.close();
}));

Deno.test("lock methods on a closed file: BadResource (sync throws, async rejects)", withFile(async (path) => {
  const f = Deno.openSync(path, { read: true });
  f.close();
  for (const call of [() => f.lockSync(), () => f.tryLockSync(true), () => f.unlockSync()]) {
    assertThrows(call, Deno.errors.BadResource, "Bad resource ID");
  }
  for (const call of [() => f.lock(true), () => f.tryLock(), () => f.unlock()]) {
    let p: Promise<unknown> | undefined;
    p = call();
    assert(p instanceof Promise, "returns a promise rather than throwing");
    await assertRejects(() => p!, Deno.errors.BadResource, "Bad resource ID");
  }
}));

for (const [holder, mine, blocks] of [
  ["ex", true, true],
  ["ex", false, true],
  ["sh", true, true],
  ["sh", false, false],
] as const) {
  const name = `${holder === "ex" ? "exclusive" : "shared"} holder in another process vs ${
    mine ? "exclusive" : "shared"
  }: tryLock ${blocks ? "fails" : "succeeds"}`;
  Deno.test(name, withFile(async (path) => {
    const child = await spawnScript(HOLDER, [path, holder]);
    try {
      assertStrictEquals(await child.line(), "locked");
      const f = await Deno.open(path, { read: true, write: true });
      try {
        assertStrictEquals(f.tryLockSync(mine), !blocks);
        assertStrictEquals(await f.tryLock(mine), !blocks);
        if (!blocks) await f.unlock();
      } finally {
        f.close();
      }
      await child.send("go");
      assertStrictEquals(await child.line(), "unlocked");
    } finally {
      await child.finish();
    }
  }));
}

Deno.test("blocking lock() waits for another process to unlock", withFile(async (path) => {
  const child = await spawnScript(HOLDER, [path, "ex"]);
  const f = await Deno.open(path, { read: true, write: true });
  try {
    assertStrictEquals(await child.line(), "locked");
    let acquired = false;
    const pending = f.lock(false).then(() => {
      acquired = true;
    });
    await new Promise((r) => setTimeout(r, 200));
    assertStrictEquals(acquired, false, "still waiting while the child holds it");
    await child.send("go");
    assertStrictEquals(await child.line(), "unlocked");
    await pending;
    assertStrictEquals(acquired, true);
    await f.unlock();
  } finally {
    f.close();
    await child.finish();
  }
}));

Deno.test("lockSync() blocks until another process releases", withFile(async (path) => {
  const child = await spawnScript(HOLDER, [path, "ex", "400"]);
  const f = Deno.openSync(path, { read: true, write: true });
  try {
    assertStrictEquals(await child.line(), "locked");
    const start = Date.now();
    f.lockSync(true);
    const waited = Date.now() - start;
    assert(waited >= 150, `lockSync returned after ${waited} ms, before the holder released`);
    f.unlockSync();
    assertStrictEquals(await child.line(), "unlocked");
  } finally {
    f.close();
    await child.finish();
  }
}));

Deno.test("a lock held by a process that exits is released", withFile(async (path) => {
  const child = await spawnScript(HOLDER, [path, "ex"]);
  try {
    assertStrictEquals(await child.line(), "locked");
    const f = Deno.openSync(path, { read: true });
    try {
      assertStrictEquals(f.tryLockSync(true), false);
      await child.send("exit");
      assertStrictEquals((await child.child.status).code, 0);
      assertStrictEquals(f.tryLockSync(true), true);
      f.unlockSync();
    } finally {
      f.close();
    }
  } finally {
    await child.finish();
  }
}));
