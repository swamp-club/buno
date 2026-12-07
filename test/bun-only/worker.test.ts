// The Worker patch: install/uninstall, the patchWorker option, merging a
// caller's own preload, and buno's FFI pool keeping Bun's own Worker.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installDenoGlobal, uninstallDenoGlobal } from "../../src/index.ts";
import { BunWorker, workerPatchInstalled } from "../../src/globals/worker.ts";

const g = globalThis as Record<string, unknown>;
const repo = resolve(import.meta.dir, "../..");

// Other files in the same `bun test` process may leave Deno installed.
const reset = () => {
  uninstallDenoGlobal();
  delete g.Deno;
};
beforeEach(reset);
afterEach(reset);

function messageFrom(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message));
  });
}

function blob(source: string): string {
  return URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
}

async function runBun(source: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn([process.execPath, "--preload", "./src/polyfill.ts", "-e", source], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
}

describe("Worker patch", () => {
  test("install wraps Worker and uninstall restores Bun's", () => {
    delete g.Deno;
    expect(globalThis.Worker).toBe(BunWorker);
    const before = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    installDenoGlobal();
    expect(workerPatchInstalled()).toBe(true);
    expect(globalThis.Worker).not.toBe(BunWorker);
    expect(Object.getPrototypeOf(globalThis.Worker)).toBe(BunWorker);
    const during = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
    expect([during.writable, during.enumerable, during.configurable]).toEqual([
      before?.writable ?? true,
      before?.enumerable ?? false,
      true,
    ]);
    uninstallDenoGlobal();
    expect(workerPatchInstalled()).toBe(false);
    expect(globalThis.Worker).toBe(BunWorker);
  });

  test("patchWorker: false leaves Worker alone", () => {
    delete g.Deno;
    installDenoGlobal({ patchWorker: false });
    expect(workerPatchInstalled()).toBe(false);
    expect(globalThis.Worker).toBe(BunWorker);
  });

  test("a patched Worker has Deno; Bun's own Worker does not", async () => {
    delete g.Deno;
    installDenoGlobal();
    const url = blob(`postMessage(typeof Deno)`);
    const patched = new Worker(url);
    const plain = new BunWorker(url);
    try {
      expect(await Promise.all([messageFrom(patched), messageFrom(plain)])).toEqual(["object", "undefined"]);
    } finally {
      patched.terminate();
      plain.terminate();
      URL.revokeObjectURL(url);
    }
  });

  test("a caller's preload runs after the polyfill", async () => {
    delete g.Deno;
    installDenoGlobal();
    const dir = mkdtempSync(join(tmpdir(), "buno-worker-preload-"));
    const own = join(dir, "own.js");
    writeFileSync(own, `globalThis.seenDeno = typeof Deno;`);
    const url = blob(`postMessage(globalThis.seenDeno)`);
    const worker = new Worker(url, { preload: own } as WorkerOptions);
    try {
      expect(await messageFrom(worker)).toBe("object");
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buno's nonblocking FFI workers do not load the polyfill", async () => {
    // A preload would show as extra startup time and memory per pool worker;
    // the observable check is that the pool spawns through Bun's Worker.
    const r = await runBun(`
      const spawned = [];
      const Patched = globalThis.Worker;
      globalThis.Worker = class extends Patched { constructor(...a) { super(...a); spawned.push("patched"); } };
      const lib = Deno.dlopen(${JSON.stringify(process.platform === "darwin" ? "libSystem.B.dylib" : process.platform === "win32" ? "ucrtbase.dll" : "libc.so.6")}, {
        abs: { parameters: ["i32"], result: "i32", nonblocking: true },
      });
      console.log(await lib.symbols.abs(-3), spawned.length);
    `);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("3 0");
  });

  test("a failure a Worker does not handle is the parent's error event", async () => {
    // The polyfill's event bridge runs in the Worker too; it must not end
    // the thread itself (the parent would only see it close).
    const r = await runBun(`
      const outcome = (source) => new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
        const worker = new Worker(url);
        const seen = [];
        worker.onmessage = (event) => seen.push(event.data);
        worker.onerror = (event) => { event.preventDefault(); resolve([...seen, "error"]); };
        worker.addEventListener("close", () => setTimeout(() => resolve([...seen, "closed"]), 200));
      });
      console.log(JSON.stringify([
        await outcome('Promise.reject(new Error("boom"))'),
        await outcome('addEventListener("unhandledrejection", () => postMessage("seen")); Promise.reject(new Error("boom"))'),
        await outcome('addEventListener("error", () => postMessage("seen")); setTimeout(() => { throw new Error("boom"); })'),
        await outcome('addEventListener("error", (e) => { e.preventDefault(); postMessage("kept"); setTimeout(() => process.exit(0), 50); }); setTimeout(() => { throw new Error("boom"); })'),
      ]));
      process.exit(0);
    `);
    expect(JSON.parse(r.stdout)).toEqual([["error"], ["seen", "error"], ["seen", "error"], ["kept", "closed"]]);
  });
});
