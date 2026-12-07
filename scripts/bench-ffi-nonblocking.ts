#!/usr/bin/env bun
/**
 * Nonblocking FFI overhead, measured the way Swamp's barrier_sync.ts uses it:
 * open a just-written chunk file, run the barrier on it through a
 * `nonblocking: true` symbol, close it. On macOS the barrier is
 * fcntl(F_BARRIERFSYNC) as in Swamp; elsewhere fsync(2) stands in.
 *
 * Runs on both runtimes and prints one JSON line:
 *   deno run -A scripts/bench-ffi-nonblocking.ts
 *   bun --preload ./src/polyfill.ts scripts/bench-ffi-nonblocking.ts
 *
 * - coldMs: the first nonblocking call (buno spawns its worker here)
 * - roundTripUs: a warm call that does no I/O (fcntl F_GETFD), i.e. the
 *   pure thread hop
 * - barrierUs: the open + barrier + close write path, per chunk
 * - syncBarrierUs: the same path with a synchronous symbol (no thread hop)
 *
 * Chunk files go under ./.cache (git-ignored), on disk like Swamp's data.
 */

// deno-lint-ignore-file no-explicit-any
const D = (globalThis as any).Deno;
const os = D.build.os as string;
const lib = os === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
if (os === "windows") {
  console.log(JSON.stringify({ skipped: "no POSIX libc on Windows" }));
  D.exit(0);
}
const O_CLOEXEC = os === "darwin" ? 0x01000000 : 0o2000000;
const barrier = os === "darwin"
  ? { name: "fcntl", parameters: ["i32", "i32"], result: "i32" }
  : { name: "fsync", parameters: ["i32"], result: "i32" };
const libc = D.dlopen(lib, {
  open: { parameters: ["buffer", "i32"], result: "i32" },
  close: { parameters: ["i32"], result: "i32" },
  fcntl: { parameters: ["i32", "i32"], result: "i32", nonblocking: true },
  barrier: { ...barrier, nonblocking: true },
  barrierSync: barrier,
}).symbols;
const barrierArgs = (fd: number) => (os === "darwin" ? [fd, 85] : [fd]);
const cString = (s: string) => new TextEncoder().encode(`${s}\0`);

const t0 = performance.now();
await libc.fcntl(0, 1);
const coldMs = performance.now() - t0;

const N = 2000;
let t = performance.now();
for (let i = 0; i < N; i++) await libc.fcntl(0, 1);
const roundTripUs = ((performance.now() - t) / N) * 1000;

// On disk (not a tmpfs /tmp), as Swamp's data directory is.
D.mkdirSync(".cache", { recursive: true });
const dir = D.makeTempDirSync({ dir: ".cache", prefix: "bench-ffi-" });
const chunks = 200;
const path = (i: number) => `${dir}/chunk-${i}`;

async function writePath(sync: boolean): Promise<number> {
  // Fresh dirty pages for every pass, so each barrier has data to flush.
  for (let i = 0; i < chunks; i++) D.writeTextFileSync(path(i), String(i % 10).repeat(4096));
  const start = performance.now();
  for (let i = 0; i < chunks; i++) {
    const fd = libc.open(cString(path(i)), O_CLOEXEC);
    try {
      if (sync) libc.barrierSync(...barrierArgs(fd));
      else await libc.barrier(...barrierArgs(fd));
    } finally {
      libc.close(fd);
    }
  }
  return ((performance.now() - start) / chunks) * 1000;
}

const barrierUs = await writePath(false);
const syncBarrierUs = await writePath(true);
D.removeSync(dir, { recursive: true });

const runtime = "Bun" in globalThis ? "bun+buno" : "deno";
const round = (n: number) => Math.round(n * 10) / 10;
console.log(JSON.stringify({
  runtime,
  os,
  barrier: barrier.name,
  coldMs: round(coldMs),
  roundTripUs: round(roundTripUs),
  barrierUs: round(barrierUs),
  syncBarrierUs: round(syncBarrierUs),
}));
