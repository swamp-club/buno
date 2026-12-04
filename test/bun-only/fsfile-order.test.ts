// FsFile call ordering (src/fs/file.ts header). Deno races sync calls against
// in-flight async ops, so these program-order outcomes are buno-only: each is
// one Deno can produce, but not reliably.

import { afterAll, describe, expect, test } from "bun:test";
import { fstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kFd } from "../../src/fs/file.ts";
import { Deno } from "../../src/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const dir = mkdtempSync(join(tmpdir(), "buno_fsorder_"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

function file(content: string, options: Parameters<typeof Deno.openSync>[1] = { read: true, write: true }) {
  const path = join(dir, `f${n++}`);
  Deno.writeTextFileSync(path, content);
  return { path, f: Deno.openSync(path, options) };
}

/** Lets a queued async op start (it begins in a microtask). */
const started = () => Promise.resolve();

describe("FsFile ordering", () => {
  test("queued write runs before a later writeSync", async () => {
    const { path, f } = file("0123456789");
    const w = f.write(enc.encode("AAAA"));
    f.writeSync(enc.encode("BB"));
    expect(await w).toBe(4);
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("AAAABB6789");
  });

  test("two queued writes run before a later writeSync", async () => {
    const { path, f } = file("0123456789");
    const a = f.write(enc.encode("AA"));
    const b = f.write(enc.encode("CC"));
    f.writeSync(enc.encode("BB"));
    expect([await a, await b]).toEqual([2, 2]);
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("AACCBB6789");
  });

  test("in-flight write reserves its range", async () => {
    const { path, f } = file("0123456789");
    const w = f.write(enc.encode("AAAA"));
    await started();
    f.writeSync(enc.encode("BB"));
    await w;
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("AAAABB6789");
  });

  test("queued and in-flight reads come before readSync", async () => {
    for (const wait of [false, true]) {
      const { f } = file("0123456789", { read: true });
      const b1 = new Uint8Array(3);
      const b2 = new Uint8Array(3);
      const r = f.read(b1);
      if (wait) await started();
      expect(f.readSync(b2)).toBe(3);
      expect(await r).toBe(3);
      expect([dec.decode(b1), dec.decode(b2)]).toEqual(["012", "345"]);
      expect(f.seekSync(0, Deno.SeekMode.Current)).toBe(6);
      f.close();
    }
  });

  test("an in-flight read past the end does not push a sync write beyond it", async () => {
    const { path, f } = file("0123");
    const r = f.read(new Uint8Array(100));
    await started();
    f.writeSync(enc.encode("B"));
    // The read may also pick up the byte written meanwhile (Deno races too).
    expect([4, 5]).toContain((await r)!);
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("0123B");
  });

  test("operations queued behind an in-flight one do not overtake it", async () => {
    const { path, f } = file("");
    const size = 1 << 22;
    const a = f.write(new Uint8Array(size).fill(65));
    const s = f.seek(0, Deno.SeekMode.End);
    await started();
    f.writeSync(enc.encode("Z"));
    expect(await a).toBe(size);
    expect(await s).toBe(size + 1);
    f.close();
    const text = Deno.readTextFileSync(path);
    expect([text.length, text.indexOf("Z")]).toEqual([size + 1, size]);
  });

  test("a short async read gives back the unused reservation", async () => {
    const { path, f } = file("01234");
    expect(await f.read(new Uint8Array(8))).toBe(5);
    expect(f.seekSync(0, Deno.SeekMode.Current)).toBe(5);
    await f.write(enc.encode("X"));
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("01234X");
  });

  test("queued seek, truncate and stat run before sync calls", async () => {
    const a = file("0123456789");
    const s = a.f.seek(5, Deno.SeekMode.Start);
    a.f.writeSync(enc.encode("ZZ"));
    expect(await s).toBe(5);
    a.f.close();
    expect(Deno.readTextFileSync(a.path)).toBe("01234ZZ789");

    const b = file("0123456789");
    const w = b.f.write(enc.encode("AAAA"));
    b.f.truncateSync(2);
    await w;
    b.f.close();
    expect(Deno.readTextFileSync(b.path)).toBe("AA");

    const c = file("0123456789");
    const big = c.f.write(enc.encode("A".repeat(14)));
    expect(c.f.statSync().size).toBe(14);
    expect(c.f.seekSync(0, Deno.SeekMode.Current)).toBe(14);
    await big;
    c.f.close();
  });

  test("append mode keeps call order", async () => {
    const { path, f } = file("01", { append: true });
    const a = f.write(enc.encode("AA"));
    f.writeSync(enc.encode("BB"));
    await a;
    await f.write(enc.encode("CC"));
    f.close();
    expect(Deno.readTextFileSync(path)).toBe("01AABBCC");
  });

  test("a queued op's error goes to its promise when a sync call drains it", async () => {
    const { f } = file("x", { read: true });
    const w = f.write(enc.encode("no"));
    expect(() => f.statSync()).not.toThrow();
    // The OS error for a write without write access (test/differential/fsfile_test.ts).
    await expect(w).rejects.toThrow(
      process.platform === "win32" ? "Access is denied. (os error 5)" : "Bad file descriptor (os error 9)",
    );
    f.close();
  });

  test("close waits for an in-flight write before closing the descriptor", async () => {
    const { path, f } = file("");
    const w = f.write(new Uint8Array(1 << 20).fill(66));
    await started();
    f.close();
    expect(await w).toBe(1 << 20);
    expect(Deno.statSync(path).size).toBe(1 << 20);
  });

  test("close runs operations queued behind an in-flight one after it", async () => {
    const { path, f } = file("");
    const size = 1 << 22;
    const w = f.write(new Uint8Array(size).fill(66));
    const s = f.stat();
    await started();
    f.close();
    expect(await w).toBe(size);
    expect((await s).size).toBe(size);
    expect(Deno.statSync(path).size).toBe(size);
  });

  test("close rejects canceled reads in call order", async () => {
    const { f } = file("0123456789", { read: true });
    const r1 = f.read(new Uint8Array(2));
    const r2 = f.read(new Uint8Array(2));
    await started();
    f.close();
    const order: string[] = [];
    r2.catch(() => order.push("r2"));
    r1.catch(() => order.push("r1"));
    const settled = await Promise.allSettled([r1, r2]);
    expect(settled.map((s) => s.status)).toEqual(["rejected", "rejected"]);
    expect(order).toEqual(["r1", "r2"]);
  });

  test("close cancels queued reads but runs queued writes", async () => {
    const { path, f } = file("0123456789");
    const r = f.read(new Uint8Array(2));
    const w = f.write(enc.encode("AA"));
    f.close();
    await expect(r).rejects.toBeInstanceOf(Deno.errors.Interrupted);
    expect(await w).toBe(2);
    expect(Deno.readTextFileSync(path)).toBe("AA23456789");
  });

  test("dispose runs a queued write", async () => {
    const path = join(dir, `f${n++}`);
    {
      using f = Deno.createSync(path);
      f.write(enc.encode("hello"));
    }
    expect(Deno.readTextFileSync(path)).toBe("hello");
  });

  test.skipIf(process.platform === "win32")("a pending read on a FIFO does not block sync calls", async () => {
    const fifo = join(dir, "fifo");
    new Deno.Command("mkfifo", { args: [fifo] }).outputSync();
    const writer = new Deno.Command("sh", { args: ["-c", `sleep 0.3; printf hi > ${fifo}`] }).spawn();
    const f = await Deno.open(fifo, { read: true });
    const buf = new Uint8Array(8);
    const r = f.read(buf);
    const t0 = performance.now();
    f.statSync();
    expect(performance.now() - t0).toBeLessThan(150);
    const got = await r;
    expect(dec.decode(buf.subarray(0, got ?? 0))).toBe("hi");
    f.close();
    await writer.status;
  });

  test.skipIf(process.platform === "win32")("close rejects a read in flight on a FIFO at once", async () => {
    const fifo = join(dir, "fifo-read");
    new Deno.Command("mkfifo", { args: [fifo] }).outputSync();
    // Holds the FIFO open without writing, so the read stays blocked.
    const writer = new Deno.Command("sh", { args: ["-c", `exec 3>${fifo}; sleep 1`] }).spawn();
    const f = await Deno.open(fifo, { read: true });
    const r = f.read(new Uint8Array(8));
    await new Promise((res) => setTimeout(res, 20));
    const t0 = performance.now();
    f.close();
    await expect(r).rejects.toBeInstanceOf(Deno.errors.Interrupted);
    expect(performance.now() - t0).toBeLessThan(500);
    await writer.status;
  });

  // Closing a descriptor under a blocked read(2) waits for the read on macOS,
  // so the descriptor closes once the canceled read's call returns.
  test.skipIf(process.platform === "win32")("close keeps a FIFO open until its blocked read returns", async () => {
    const fifo = join(dir, "fifo-deferred");
    new Deno.Command("mkfifo", { args: [fifo] }).outputSync();
    const writer = new Deno.Command("sh", { args: ["-c", `exec 3>${fifo}; sleep 0.3`] }).spawn();
    const f = await Deno.open(fifo, { read: true });
    const fd = (f as unknown as Record<symbol, number>)[kFd]!;
    const r = f.read(new Uint8Array(8));
    await new Promise((res) => setTimeout(res, 20));
    const t0 = performance.now();
    f.close();
    expect(performance.now() - t0).toBeLessThan(100);
    await expect(r).rejects.toBeInstanceOf(Deno.errors.Interrupted);
    // The FIFO's identity, so a reused descriptor number does not read as still open.
    const { dev, ino } = fstatSync(fd);
    const isFifoOpen = () => {
      try {
        const st = fstatSync(fd);
        return st.dev === dev && st.ino === ino;
      } catch {
        return false;
      }
    };
    expect(() => f.close()).toThrow(Deno.errors.BadResource);
    await writer.status;
    // The writer is gone, so the blocked read returns EOF and the descriptor closes.
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline && isFifoOpen()) {
      await new Promise((res) => setTimeout(res, 10));
    }
    expect(isFifoOpen()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("close does not block on a write queued for a FIFO", async () => {
    const fifo = join(dir, "fifo-write");
    new Deno.Command("mkfifo", { args: [fifo] }).outputSync();
    // Opens the FIFO but reads only later, so a large write fills the pipe.
    const reader = new Deno.Command("sh", { args: ["-c", `exec 3<${fifo}; sleep 0.5; cat <&3 >/dev/null`] }).spawn();
    const f = await Deno.open(fifo, { write: true });
    const size = 256 * 1024;
    const w = f.write(new Uint8Array(size));
    const t0 = performance.now();
    f.close();
    expect(performance.now() - t0).toBeLessThan(250);
    expect(await w).toBe(size);
    await reader.status;
  });
});
