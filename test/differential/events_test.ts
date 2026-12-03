// Global lifecycle events: error, unhandledrejection (with preventDefault
// keeping the process alive), beforeunload, and unload (including on
// Deno.exit). Each case runs in a child process.

import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";
import { runScript } from "./_child.ts";

Deno.test("PromiseRejectionEvent exists and carries promise and reason", () => {
  const promise = Promise.resolve();
  const ev = new PromiseRejectionEvent("unhandledrejection", { promise, reason: 42, cancelable: true });
  assertStrictEquals(ev.type, "unhandledrejection");
  assertStrictEquals(ev.promise, promise);
  assertStrictEquals(ev.reason, 42);
  assertStrictEquals(ev.cancelable, true);
  assert(ev instanceof Event);
});

Deno.test("unload fires on Deno.exit()", async () => {
  const r = await runScript(`
    addEventListener("unload", () => console.log("unload"));
    console.log("before");
    Deno.exit(3);
    console.log("not reached");
  `);
  assertEquals([r.code, r.stdout], [3, "before\nunload\n"]);
});

Deno.test("beforeunload then unload fire on natural exit", async () => {
  const r = await runScript(`
    addEventListener("beforeunload", (e) => console.log("beforeunload", e.cancelable));
    addEventListener("unload", (e) => console.log("unload", e.cancelable));
  `);
  assertEquals([r.code, r.stdout], [0, "beforeunload true\nunload false\n"]);
});

Deno.test("onunload property handler fires once", async () => {
  const r = await runScript(`
    globalThis.onunload = () => console.log("onunload");
    Deno.exit(0);
  `);
  assertEquals([r.code, r.stdout], [0, "onunload\n"]);
});

Deno.test("a prevented error event keeps the process alive", async () => {
  const r = await runScript(`
    addEventListener("error", (e) => {
      console.log("caught", e.message, e.error?.message);
      e.preventDefault();
    });
    setTimeout(() => { throw new Error("boom"); }, 0);
    setTimeout(() => console.log("still alive"), 50);
  `);
  assertEquals([r.code, r.stdout], [0, "caught Uncaught Error: boom boom\nstill alive\n"]);
});

Deno.test("an unprevented error event still crashes the process", async () => {
  const r = await runScript(`
    addEventListener("error", () => console.log("seen"));
    setTimeout(() => { throw new Error("boom"); }, 0);
    setTimeout(() => console.log("not reached"), 200);
  `);
  assertStrictEquals(r.stdout, "seen\n");
  assertStrictEquals(r.code, 1);
  assert(r.stderr.includes("boom"), r.stderr);
});

Deno.test("a prevented unhandledrejection keeps the process alive", async () => {
  const r = await runScript(`
    addEventListener("unhandledrejection", (e) => {
      console.log("caught", e.reason?.message, e.promise instanceof Promise);
      e.preventDefault();
    });
    Promise.reject(new Error("nope"));
    setTimeout(() => console.log("still alive"), 50);
  `);
  assertEquals([r.code, r.stdout], [0, "caught nope true\nstill alive\n"]);
});

Deno.test("an unprevented unhandledrejection crashes the process", async () => {
  const r = await runScript(`
    addEventListener("unhandledrejection", () => console.log("seen"));
    Promise.reject(new Error("nope"));
    setTimeout(() => console.log("not reached"), 200);
  `);
  assertStrictEquals(r.stdout, "seen\n");
  assertStrictEquals(r.code, 1);
  assert(r.stderr.includes("nope"), r.stderr);
});

Deno.test("onunhandledrejection property handler can prevent the default", async () => {
  const r = await runScript(`
    globalThis.onunhandledrejection = (e) => { console.log("handler", e.reason); e.preventDefault(); };
    Promise.reject("x");
    setTimeout(() => console.log("alive"), 50);
  `);
  assertEquals([r.code, r.stdout], [0, "handler x\nalive\n"]);
});

Deno.test("removing the listener restores the default crash", async () => {
  const r = await runScript(`
    const h = (e) => e.preventDefault();
    addEventListener("unhandledrejection", h);
    removeEventListener("unhandledrejection", h);
    Promise.reject(new Error("again"));
    setTimeout(() => console.log("not reached"), 200);
  `);
  assertStrictEquals(r.stdout, "");
  assertStrictEquals(r.code, 1);
});
