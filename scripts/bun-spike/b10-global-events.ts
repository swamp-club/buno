/**
 * B10 — Deno dispatches `error`, `unhandledrejection`, `beforeunload`, `unload` on globalThis.
 * Does Bun? If not, can `process` events be bridged with working preventDefault() and no
 * double reporting?
 */
import { assert, check, done, info, row, runBunScript } from "./lib.ts";

row("b10", "global lifecycle events (error, unhandledrejection, beforeunload, unload)");

/** Candidate bridge, kept minimal; src/globals/events.ts will be modeled on whatever passes here. */
const BRIDGE = `
const PRE = (globalThis as any).PromiseRejectionEvent;
process.on("uncaughtException", (error) => {
  const ev = new ErrorEvent("error", { error, message: (error as Error)?.message ?? String(error), cancelable: true });
  if (globalThis.dispatchEvent(ev)) {
    console.error("Uncaught", error);
    process.exit(1);
  }
});
process.on("unhandledRejection", (reason, promise) => {
  const ev = PRE
    ? new PRE("unhandledrejection", { reason, promise, cancelable: true })
    : Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason, promise });
  if (globalThis.dispatchEvent(ev)) {
    console.error("Uncaught (in promise)", reason);
    process.exit(1);
  }
});
let unloaded = false;
process.on("beforeExit", () => {
  const ev = new Event("beforeunload", { cancelable: true });
  globalThis.dispatchEvent(ev);
});
process.on("exit", () => {
  if (unloaded) return;
  unloaded = true;
  globalThis.dispatchEvent(new Event("unload"));
});
`;

interface Child {
  exit: number | null;
  stdout: string;
  stderr: string;
}
async function child(body: string, bridge: boolean): Promise<Child> {
  const r = await runBunScript(`${bridge ? BRIDGE : ""}\n${body}`, { timeoutMs: 10_000 });
  return { exit: r.exitCode, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}
/** Bun prints an error as a source excerpt followed by "error: <message>"; count the latter. */
const reportsOf = (stderr: string, message: string) => stderr.split("\n").filter((l) => l.trim() === `error: ${message}`).length;
const linesEqual = (stdout: string, line: string) => stdout.split("\n").filter((l) => l === line).length;

check("native dispatch (no bridge): which events does Bun fire on globalThis?", async () => {
  const err = await child(
    `addEventListener("error", (e) => { console.log("NATIVE_ERROR"); e.preventDefault(); });
     setTimeout(() => { throw new Error("boom-native"); }, 10);
     setTimeout(() => console.log("STILL_ALIVE"), 200);`,
    false,
  );
  const rej = await child(
    `addEventListener("unhandledrejection", (e) => { console.log("NATIVE_REJECTION"); e.preventDefault(); });
     Promise.reject(new Error("rej-native"));
     setTimeout(() => console.log("STILL_ALIVE"), 200);`,
    false,
  );
  const unload = await child(
    `addEventListener("beforeunload", () => console.log("NATIVE_BEFOREUNLOAD"));
     addEventListener("unload", () => console.log("NATIVE_UNLOAD"));
     setTimeout(() => {}, 10);`,
    false,
  );
  const pre = await child(`console.log("PRE=" + typeof (globalThis as any).PromiseRejectionEvent + " ERR=" + typeof ErrorEvent);`, false);
  return info({
    error: { dispatched: err.stdout.includes("NATIVE_ERROR"), preventDefaultKeptAlive: err.stdout.includes("STILL_ALIVE"), exit: err.exit },
    unhandledrejection: { dispatched: rej.stdout.includes("NATIVE_REJECTION"), preventDefaultKeptAlive: rej.stdout.includes("STILL_ALIVE"), exit: rej.exit },
    beforeunload: unload.stdout.includes("NATIVE_BEFOREUNLOAD"),
    unload: unload.stdout.includes("NATIVE_UNLOAD"),
    constructors: pre.stdout,
  });
});

check("bridged error: preventDefault() keeps the process alive; nothing printed", async () => {
  const r = await child(
    `addEventListener("error", (e) => { console.log("GOT " + (e as ErrorEvent).error.message + " " + (e as ErrorEvent).message); e.preventDefault(); });
     setTimeout(() => { throw new Error("boom"); }, 10);
     setTimeout(() => console.log("STILL_ALIVE"), 200);`,
    true,
  );
  assert(r.stdout.includes("GOT boom boom") && r.stdout.includes("STILL_ALIVE") && r.exit === 0, "prevented error keeps running", r);
  assert(!r.stderr.includes("boom"), "no error output", r);
  return r;
});

check("bridged error: not prevented → reported once, exit 1", async () => {
  const r = await child(
    `addEventListener("error", () => console.log("LISTENER_SAW"));
     setTimeout(() => { throw new Error("boom-unprevented"); }, 10);
     setTimeout(() => console.log("STILL_ALIVE"), 300);`,
    true,
  );
  const reports = reportsOf(r.stderr, "boom-unprevented");
  assert(r.stdout.includes("LISTENER_SAW") && !r.stdout.includes("STILL_ALIVE") && r.exit === 1, "exits 1", r);
  assert(reports === 1, "error reported exactly once", r);
  return { exit: r.exit, timesReported: reports, stderr: r.stderr.slice(0, 300) };
});

check("bridged error: synchronous top-level throw", async () => {
  const r = await child(
    `addEventListener("error", (e) => { console.log("GOT_TOP " + (e as ErrorEvent).message); e.preventDefault(); });
     setTimeout(() => console.log("STILL_ALIVE"), 200);
     throw new Error("top-level");`,
    true,
  );
  return info({
    listenerSaw: r.stdout.includes("GOT_TOP"),
    keptAlive: r.stdout.includes("STILL_ALIVE"),
    exit: r.exit,
    stderr: r.stderr.slice(0, 300),
    // Measured on Deno 2.9.8: a top-level module throw is NOT delivered to "error" listeners; it is
    // reported as "Uncaught (in promise) Error: top-level" and the process exits 1.
    denoBaseline: { listenerSaw: false, keptAlive: false, exit: 1 },
    note: "the bridge must distinguish module-evaluation throws from later uncaught exceptions to match Deno",
  });
});

check("bridged unhandledrejection: preventDefault() and not prevented", async () => {
  const prevented = await child(
    `addEventListener("unhandledrejection", (e: any) => { console.log("GOT " + e.reason.message + " promise=" + (e.promise instanceof Promise)); e.preventDefault(); });
     Promise.reject(new Error("rej"));
     setTimeout(() => console.log("STILL_ALIVE"), 200);`,
    true,
  );
  const unprevented = await child(
    `addEventListener("unhandledrejection", () => console.log("LISTENER_SAW"));
     Promise.reject(new Error("rej-unprevented"));
     setTimeout(() => console.log("STILL_ALIVE"), 300);`,
    true,
  );
  assert(prevented.stdout.includes("GOT rej promise=true") && prevented.stdout.includes("STILL_ALIVE") && prevented.exit === 0, "prevented rejection", prevented);
  assert(!prevented.stderr.includes("rej"), "no output when prevented", prevented);
  assert(unprevented.exit === 1 && !unprevented.stdout.includes("STILL_ALIVE"), "unprevented exits 1", unprevented);
  return { prevented, unprevented: { exit: unprevented.exit, timesReported: reportsOf(unprevented.stderr, "rej-unprevented") } };
});

check("bridged unload/beforeunload: natural exit, process.exit(), exitCode", async () => {
  const natural = await child(
    `addEventListener("beforeunload", () => console.log("BEFOREUNLOAD"));
     addEventListener("unload", () => console.log("UNLOAD"));
     setTimeout(() => {}, 10);`,
    true,
  );
  const explicit = await child(
    `addEventListener("beforeunload", () => console.log("BEFOREUNLOAD"));
     addEventListener("unload", () => console.log("UNLOAD exitCode=" + process.exitCode));
     process.exitCode = 3;
     setTimeout(() => process.exit(), 10);`,
    true,
  );
  const keepAlive = await child(
    `let n = 0;
     addEventListener("beforeunload", (e) => { if (n++ === 0) { e.preventDefault(); setTimeout(() => console.log("EXTRA_WORK"), 10); } });
     addEventListener("unload", () => console.log("UNLOAD n=" + n));`,
    true,
  );
  assert(natural.stdout === "BEFOREUNLOAD\nUNLOAD", "natural exit: beforeunload then unload", natural);
  assert(explicit.stdout === "UNLOAD exitCode=3" && explicit.exit === 3, "process.exit(): unload only, exitCode kept (Deno 2.9.8 measured: 'UNLOAD exitCode=3', exit 3)", explicit);
  assert(linesEqual(natural.stdout, "UNLOAD") === 1, "unload once", natural);
  return { natural: natural.stdout, explicit: { stdout: explicit.stdout, exit: explicit.exit }, beforeunloadSchedulesWork: keepAlive.stdout };
});

await done();
