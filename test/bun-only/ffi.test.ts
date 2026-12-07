// FFI behavior that only shows on Bun: process lifetime around the
// nonblocking worker pool and referenced callbacks, address stability of
// small typed arrays, and nonblocking calls inside a compiled executable.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Deno } from "../../src/index.ts";

const repo = resolve(import.meta.dir, "../..");
const os = process.platform;
const LIBC = os === "win32" ? "ucrtbase.dll" : os === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
const sleeper = os === "win32"
  ? `Deno.dlopen("kernel32.dll", { sleep: { name: "Sleep", parameters: ["u32"], result: "void", nonblocking: true } })`
  : `Deno.dlopen(${JSON.stringify(LIBC)}, { sleep: { name: "usleep", parameters: ["u32"], result: "i32", nonblocking: true } })`;
const sleepArg = (ms: number) => (os === "win32" ? ms : ms * 1000);

async function run(cmd: string[], timeout = 20_000): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { cwd: repo, stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr, ms: performance.now() - t0 };
}

const runScript = (source: string) => run([process.execPath, "--preload", "./src/polyfill.ts", "-e", source]);

describe("nonblocking FFI and process lifetime", () => {
  test("a pending call keeps the process alive; idle workers do not", async () => {
    const r = await runScript(`
      const lib = ${sleeper};
      const t0 = performance.now();
      lib.symbols.sleep(${sleepArg(300)}).then(() => console.log("done", Math.round(performance.now() - t0) >= 250));
    `);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("done true");
    expect(r.code).toBe(0);
    // The worker is unref'd once idle: the process exits right after the call.
    expect(r.ms).toBeLessThan(5_000);
  });

  test("more concurrent calls than workers are queued, and all settle", async () => {
    const r = await runScript(`
      const lib = ${sleeper};
      const t0 = performance.now();
      await Promise.all(Array.from({ length: 12 }, () => lib.symbols.sleep(${sleepArg(100)})));
      console.log("all", Math.round(performance.now() - t0) < 1500);
    `);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("all true");
  });

  test("a referenced UnsafeCallback keeps the process alive until unref", async () => {
    const r = await runScript(`
      const cb = new Deno.UnsafeCallback({ parameters: [], result: "void" }, () => {});
      cb.ref();
      const t = setTimeout(() => { console.log("unref"); cb.unref(); }, 300);
      Deno.unrefTimer(t);
    `);
    expect(r.stdout.trim()).toBe("unref");
    expect(r.code).toBe(0);
  });
});

describe("pointers into small typed arrays", () => {
  test("stay valid after the ArrayBuffer is materialized", () => {
    const lib = Deno.dlopen(LIBC, { strlen: { parameters: ["buffer"], result: "usize" } });
    try {
      const bytes = new TextEncoder().encode("abc\0");
      const p = Deno.UnsafePointer.of(bytes)!;
      void bytes.buffer;
      bytes[1] = 0x5a;
      expect(Deno.UnsafePointerView.getCString(p)).toBe("aZc");
      const small = new Uint8Array([0x68, 0x69, 0]);
      expect(lib.symbols.strlen(small)).toBe(2n);
      expect(Deno.UnsafePointer.value(Deno.UnsafePointer.of(small))).toBe(Deno.UnsafePointer.value(Deno.UnsafePointer.of(small)));
    } finally {
      lib.close();
    }
  });
});

describe("compiled executable", () => {
  test("nonblocking calls run in a bun build --compile binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buno-ffi-compile-"));
    try {
      const entry = join(dir, "main.ts");
      await Bun.write(
        entry,
        `import ${JSON.stringify(join(repo, "src", "polyfill.ts"))};
         const lib = Deno.dlopen(${JSON.stringify(LIBC)}, { abs: { parameters: ["i32"], result: "i32", nonblocking: true } });
         console.log(await lib.symbols.abs(-42));`,
      );
      const exe = join(dir, os === "win32" ? "main.exe" : "main");
      const build = await run([process.execPath, "build", "--compile", entry, "--outfile", exe], 120_000);
      expect(build.code).toBe(0);
      const r = await run([exe]);
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe("42");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
