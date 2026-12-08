// Global lifecycle events: error, unhandledrejection (with preventDefault
// keeping the process alive), beforeunload, and unload (including on
// Deno.exit). Each case runs in a child process.

import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";
import { runChild, runScript } from "./_child.ts";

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

// signal-exit (ink, restore-cursor) hooks process "exit" and wraps
// process.reallyExit; neither runs on Deno.exit(), only on process.exit()
// and at a natural exit. Found by scripts/run-swamp-deps.ts: restore-cursor
// wrote an extra cursor-show code when ink's output ended in Deno.exit().
Deno.test("Deno.exit() runs unload, not process \"exit\" listeners or a wrapped reallyExit", async () => {
  const script = `
    import process from "node:process";
    const reallyExit = process.reallyExit;
    process.reallyExit = (code) => { console.log("wrapped reallyExit", code); reallyExit.call(process, code); };
    process.on("exit", (code) => console.log("exit event", code));
    addEventListener("unload", () => console.log("unload"));
    if (Deno.args[0] === "deno") Deno.exit(4);
    else if (Deno.args[0] === "process") process.exit(5);
  `;
  const viaDeno = await runChild(script, { args: ["deno"] });
  assertEquals([viaDeno.code, viaDeno.stdout], [4, "unload\n"]);
  // process.exit() and a natural exit run all three. (The order differs:
  // Deno dispatches unload last on process.exit(), buno first.)
  const viaProcess = await runChild(script, { args: ["process"] });
  assertEquals(
    [viaProcess.code, viaProcess.stdout.trim().split("\n").sort()],
    [5, ["exit event 5", "unload", "wrapped reallyExit 5"]],
  );
  const natural = await runChild(script);
  assertEquals([natural.code, natural.stdout], [0, "unload\nexit event 0\n"]);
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

Deno.test("load fires after the main module's microtasks, before its timers", async () => {
  const r = await runScript(`
    addEventListener("load", (e) => console.log("load", e.constructor.name, e.cancelable));
    addEventListener("beforeunload", () => console.log("beforeunload"));
    addEventListener("unload", () => console.log("unload"));
    setTimeout(() => console.log("timeout"), 0);
    queueMicrotask(() => console.log("micro"));
    console.log("main");
  `);
  assertEquals([r.code, r.stdout], [0, "main\nmicro\nload Event false\ntimeout\nbeforeunload\nunload\n"]);
});

Deno.test("load waits for top-level await; onload receives it", async () => {
  const r = await runScript(`
    globalThis.onload = (e) => console.log("onload", e.type);
    setTimeout(() => console.log("timeout"), 0);
    await new Promise((res) => setTimeout(res, 20));
    console.log("after await");
    setTimeout(() => console.log("timeout after await"), 0);
  `);
  assertEquals([r.code, r.stdout], [0, "timeout\nafter await\nonload load\ntimeout after await\n"]);
});

Deno.test("load does not fire when the main module throws", async () => {
  const r = await runScript(`
    addEventListener("load", () => console.log("load"));
    addEventListener("unload", () => console.log("unload"));
    await new Promise((res) => setTimeout(res, 10));
    throw new Error("boom");
  `);
  assertEquals([r.code, r.stdout], [1, ""]);
});

Deno.test("a load listener added after load never runs", async () => {
  const r = await runScript(`
    setTimeout(() => addEventListener("load", () => console.log("late load")), 0);
    setTimeout(() => console.log("done"), 20);
  `);
  assertEquals([r.code, r.stdout], [0, "done\n"]);
});

Deno.test("unload does not fire on a rejection no listener handles", async () => {
  const r = await runScript(`
    addEventListener("unload", () => console.log("unload"));
    Promise.reject(new Error("rej"));
  `);
  assertEquals([r.code, r.stdout], [1, ""]);
});

Deno.test("unload does not fire on a rejection a listener sees but does not prevent", async () => {
  const r = await runScript(`
    addEventListener("unhandledrejection", () => console.log("saw"));
    addEventListener("unload", () => console.log("unload"));
    Promise.reject(new Error("rej"));
  `);
  assertEquals([r.code, r.stdout], [1, "saw\n"]);
});

Deno.test("only the first of two rejections in one pass is reported", async () => {
  const r = await runScript(`
    Promise.reject(new Error("first"));
    Promise.reject(new Error("second"));
  `);
  assertEquals(r.code, 1);
  assert(r.stderr.includes("first"), r.stderr);
  assert(!r.stderr.includes("second"), r.stderr);
});

Deno.test("a listener that does not prevent sees only the first of two rejections in one pass", async () => {
  const r = await runScript(`
    addEventListener("unhandledrejection", (e) => console.log("saw", e.reason.message));
    Promise.reject(new Error("first"));
    Promise.reject(new Error("second"));
  `);
  assertEquals([r.code, r.stdout], [1, "saw first\n"]);
  assert(r.stderr.includes("first"), r.stderr);
  assert(!r.stderr.includes("second"), r.stderr);
});

Deno.test("unload does not fire on a fatal rejection when NODE_OPTIONS asks to warn", async () => {
  // Neither runtime honors --unhandled-rejections from NODE_OPTIONS.
  const r = await runScript(
    `
    addEventListener("unload", () => console.log("unload"));
    Promise.reject(new Error("rej"));
  `,
    { NODE_OPTIONS: "--unhandled-rejections=warn" },
  );
  assertEquals([r.code, r.stdout], [1, ""]);
});

Deno.test("a process listener sees a rejection once when a global listener does not prevent it", async () => {
  const r = await runScript(`
    import process from "node:process";
    addEventListener("unhandledrejection", () => console.log("global saw"));
    process.on("unhandledRejection", (reason) => console.log("process saw", reason.message));
    Promise.reject(new Error("rej"));
  `);
  assertEquals([r.code, r.stdout], [0, "global saw\nprocess saw rej\n"]);
});

Deno.test("unload fires when a process listener handles the rejection", async () => {
  const r = await runScript(`
    import process from "node:process";
    addEventListener("unload", () => console.log("unload"));
    process.on("unhandledRejection", (reason) => console.log("process saw", reason.message));
    Promise.reject(new Error("rej"));
  `);
  assertEquals([r.code, r.stdout], [0, "process saw rej\nunload\n"]);
});
