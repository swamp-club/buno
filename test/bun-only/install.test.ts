// installDenoGlobal / uninstallDenoGlobal: force, restore, option flags,
// and the lifecycle bridges they install (item 15, item 18).

import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { globalEventsInstalled } from "../../src/globals/events.ts";
import { bunoVersion, Deno, installDenoGlobal, isBuno, uninstallDenoGlobal } from "../../src/index.ts";
import { trackedTimerCount } from "../../src/timers.ts";

const g = globalThis as Record<string, unknown>;
const repo = resolve(import.meta.dir, "../..");

afterEach(() => {
  uninstallDenoGlobal();
  delete g.Deno;
});

async function runBun(source: string, preload = true): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = preload ? ["--preload", "./src/polyfill.ts", "-e", source] : ["-e", source];
  const p = Bun.spawn([process.execPath, ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

describe("installDenoGlobal", () => {
  test("defines globalThis.Deno with Deno's descriptor", () => {
    delete g.Deno;
    expect(installDenoGlobal()).toBe(Deno);
    const d = Object.getOwnPropertyDescriptor(globalThis, "Deno")!;
    expect([d.value === Deno, d.writable, d.enumerable, d.configurable]).toEqual([true, false, true, true]);
  });

  test("is idempotent", () => {
    delete g.Deno;
    installDenoGlobal();
    expect(installDenoGlobal()).toBe(Deno);
    expect(g.Deno).toBe(Deno);
  });

  test("keeps an existing Deno unless force, and uninstall restores it", () => {
    const other = { other: true };
    Object.defineProperty(globalThis, "Deno", { value: other, writable: true, configurable: true });
    expect(installDenoGlobal()).toBe(other as never);
    expect(g.Deno).toBe(other);

    expect(installDenoGlobal({ force: true })).toBe(Deno);
    expect(g.Deno).toBe(Deno);

    uninstallDenoGlobal();
    expect(g.Deno).toBe(other);
    const d = Object.getOwnPropertyDescriptor(globalThis, "Deno")!;
    expect(d.writable).toBe(true);
  });

  test("uninstall removes the global when there was none", () => {
    delete g.Deno;
    installDenoGlobal();
    uninstallDenoGlobal();
    expect("Deno" in globalThis).toBe(false);
    // A second uninstall is a no-op.
    uninstallDenoGlobal();
  });

  test("uninstall leaves a Deno that someone else installed afterwards", () => {
    delete g.Deno;
    installDenoGlobal();
    const replacement = { replacement: true };
    Object.defineProperty(globalThis, "Deno", { value: replacement, configurable: true });
    uninstallDenoGlobal();
    expect(g.Deno).toBe(replacement);
  });

  test("patchGlobalEvents defaults to true and is undone by uninstall", () => {
    const exitBefore = process.listenerCount("exit");
    const beforeExitBefore = process.listenerCount("beforeExit");
    delete g.Deno;
    installDenoGlobal();
    expect(globalEventsInstalled()).toBe(true);
    expect(Object.getOwnPropertyDescriptor(globalThis, "onunhandledrejection")?.get).toBeFunction();
    uninstallDenoGlobal();
    expect(globalEventsInstalled()).toBe(false);
    expect(process.listenerCount("exit")).toBe(exitBefore);
    expect(process.listenerCount("beforeExit")).toBe(beforeExitBefore);
  });

  test("patchGlobalEvents: false installs no bridges", () => {
    delete g.Deno;
    installDenoGlobal({ patchGlobalEvents: false });
    expect(globalEventsInstalled()).toBe(false);
  });

  test("patchTimers resolves numeric ids and forgets fired timers", async () => {
    delete g.Deno;
    const original = globalThis.setTimeout;
    installDenoGlobal({ patchTimers: true });
    expect(globalThis.setTimeout).not.toBe(original);
    const before = trackedTimerCount();
    let fired = false;
    const t = setTimeout(() => {
      fired = true;
    }, 1);
    const id = Number(t);
    expect(trackedTimerCount()).toBe(before + 1);
    Deno.unrefTimer(id);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    Deno.refTimer(id);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(true);
    await new Promise((r) => original(r, 20));
    expect(fired).toBe(true);
    expect(trackedTimerCount()).toBe(before);
    const i = setInterval(() => {}, 1000);
    clearInterval(i);
    expect(trackedTimerCount()).toBe(before);
    uninstallDenoGlobal();
    expect(globalThis.setTimeout).toBe(original);
  });

  test("without patchTimers, timer objects still work and numbers are ignored", () => {
    delete g.Deno;
    installDenoGlobal();
    const t = setTimeout(() => {}, 1000);
    Deno.unrefTimer(t as unknown as number);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    Deno.refTimer(Number(t));
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    clearTimeout(t);
  });

  test("version overrides apply until uninstall", () => {
    delete g.Deno;
    installDenoGlobal({ version: { deno: "9.9.9" } });
    expect(Deno.version.deno).toBe("9.9.9");
    expect(Deno.version.typescript).toBe("6.0.3");
    uninstallDenoGlobal();
    installDenoGlobal();
    expect(Deno.version.deno).toBe("2.9.8");
  });

  test("a permissions policy applies until uninstall", () => {
    delete g.Deno;
    installDenoGlobal({ permissions: { write: false, net: "prompt" } });
    expect(Deno.permissions.querySync({ name: "write" }).state).toBe("denied");
    expect(Deno.permissions.querySync({ name: "net" }).state).toBe("prompt");
    expect(Deno.permissions.querySync({ name: "read" }).state).toBe("granted");
    uninstallDenoGlobal();
    installDenoGlobal();
    expect(Deno.permissions.querySync({ name: "write" }).state).toBe("granted");
  });

  test("patchFetch and patchWebSocket are accepted (Phase 2 no-ops)", () => {
    delete g.Deno;
    const fetchBefore = globalThis.fetch;
    installDenoGlobal({ patchFetch: true, patchWebSocket: true });
    expect(globalThis.fetch).toBe(fetchBefore);
  });
});

describe("exports", () => {
  test("isBuno and bunoVersion", () => {
    expect(isBuno).toBe(true);
    expect(bunoVersion).toBe(pkg.version);
  });

  test("Deno.version.deno is the clean reference semver", () => {
    expect(Deno.version.deno).toBe("2.9.8");
  });
});

describe("lifecycle bridges in a child process", () => {
  test("preventDefault on unhandledrejection keeps the process alive", async () => {
    const r = await runBun(`
      addEventListener("unhandledrejection", (e) => e.preventDefault());
      Promise.reject(new Error("x"));
      setTimeout(() => console.log("alive"), 30);
    `);
    expect([r.code, r.stdout]).toEqual([0, "alive\n"]);
  });

  test("unload fires once on Deno.exit()", async () => {
    const r = await runBun(`
      addEventListener("unload", () => console.log("unload"));
      Deno.exit(4);
    `);
    expect([r.code, r.stdout]).toEqual([4, "unload\n"]);
  });

  test("Deno.exit can be replaced (Swamp's exit interception)", async () => {
    const r = await runBun(`
      const realExit = Deno.exit;
      Deno.exit = (code) => { console.log("intercepted", code); realExit(0); };
      Deno.exit(9);
    `);
    expect([r.code, r.stdout]).toEqual([0, "intercepted 9\n"]);
  });

  test("with patchGlobalEvents: false, listeners do not see rejections", async () => {
    const r = await runBun(
      `
      const { installDenoGlobal } = await import("./src/index.ts");
      installDenoGlobal({ patchGlobalEvents: false });
      addEventListener("unhandledrejection", (e) => { console.log("seen"); e.preventDefault(); });
      Promise.reject(new Error("unbridged"));
      setTimeout(() => console.log("not reached"), 100);
    `,
      false,
    );
    expect(r.stdout).toBe("");
    expect(r.code).not.toBe(0);
  });

  // buno reports a fatal rejection itself; the report must read as Bun's own.
  test.each([
    ["an Error", `Promise.reject(new Error("boom"))`],
    ["an Error with a cause", `Promise.reject(new Error("outer", { cause: new Error("inner") }))`],
    ["a number", `Promise.reject(42)`],
    ["a string", `Promise.reject("str")`],
    ["null", `Promise.reject(null)`],
    ["a symbol", `Promise.reject(Symbol("s"))`],
    ["a bigint", `Promise.reject(10n)`],
    ["an object", `Promise.reject({ a: 1 })`],
    ["an array", `Promise.reject([1, 2])`],
  ])("a fatal rejection of %s is reported as plain Bun reports it", async (_, source) => {
    const [buno, bun] = await Promise.all([runBun(source), runBun(source, false)]);
    const footer = /\s*Bun v[^\n]*\n?$/;
    expect(bun.stderr).toMatch(footer);
    expect(buno.code).toBe(1);
    expect(buno.stderr.trimEnd()).toBe(bun.stderr.replace(footer, "").trimEnd());
  });
});
