/**
 * B14 — Deno.upgradeWebSocket returns `response` with status 101. The plan assumed a sentinel Response
 * subclass would be needed to report 101; check that and the simpler direct construction.
 */
import { assert, check, done, info, onCleanup, row } from "./lib.ts";

row("b14", "sentinel Response reporting status === 101");

// Measured on Deno 2.9.8: `new Response(null, { status: 101 })` does not throw either (WHATWG says 200–599).
check("new Response(null, { status: 101 }) is constructible (Deno 2.9.8: also allowed)", () => {
  try {
    const r = new Response(null, { status: 101 });
    return info({ threw: false, status: r.status, ok: r.ok, note: "Bun accepts status 101 directly; a plain Response may serve as the sentinel" });
  } catch (e) {
    return info({ threw: true, error: `${(e as Error).name}: ${(e as Error).message}` });
  }
});

check("Response subclass with a status getter", () => {
  // A class getter is what the shim would write; TS rejects overriding a property with an accessor,
  // so the getters are installed on the subclass prototype instead (same runtime shape).
  class UpgradeResponse extends Response {}
  Object.defineProperty(UpgradeResponse.prototype, "status", { get: () => 101 });
  Object.defineProperty(UpgradeResponse.prototype, "ok", { get: () => false });
  const r = new UpgradeResponse(null, { status: 200 });
  assert(r.status === 101 && r instanceof Response, "subclass reports 101 and is a Response", { status: r.status });
  return { status: r.status, ok: r.ok, instanceofResponse: r instanceof Response, statusText: r.statusText, protoStatus: Response.prototype.constructor.name };
});

check("Object.defineProperty(status) on a Response instance", () => {
  const r = new Response(null, { status: 200 });
  let defined: string = "ok";
  try {
    Object.defineProperty(r, "status", { value: 101, configurable: true });
  } catch (e) {
    defined = `threw: ${(e as Error).message}`;
  }
  assert(r.status === 101, "instance property shadows the prototype getter", { status: r.status, defined });
  return { status: r.status, defined, cloneStatus: r.clone().status };
});

check("Bun.serve treats a returned sentinel after server.upgrade() as handled", async () => {
  class UpgradeResponse extends Response {}
  Object.defineProperty(UpgradeResponse.prototype, "status", { get: () => 101 });
  const events: string[] = [];
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, s) {
      if (s.upgrade(req)) return new UpgradeResponse(null, { status: 200 });
      return new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        events.push("open");
        ws.send("hi");
      },
      message() {},
    },
  });
  onCleanup(() => srv.stop(true));
  const msg = await new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
    const t = setTimeout(() => resolve("timeout"), 3000);
    ws.onmessage = (e) => {
      clearTimeout(t);
      ws.close();
      resolve(String(e.data));
    };
    ws.onerror = () => resolve("error");
  });
  assert(msg === "hi", "upgrade completed when the handler returned the sentinel", { msg, events });
  return { message: msg, events, note: "returning undefined is Bun's documented contract; the sentinel is only what Deno code sees" };
});

await done();
