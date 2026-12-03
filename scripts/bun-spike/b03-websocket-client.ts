/**
 * B3 — WebSocket client options needed for new WebSocket(url, { headers, client, protocols }).
 *  - Host header override, and bypassing environment proxies (direct-TCP clients)
 *  - server that selects no subprotocol although the client offered some
 *  - `instanceof` after globalThis.WebSocket is wrapped
 *  - custom CA for wss: via tls.ca
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { assert, check, done, fixtures, info, onCleanup, readFixture, row, runBunScript } from "./lib.ts";

row("b03", "WebSocket client options (Host, proxy bypass, subprotocols, instanceof, tls.ca)");

const ca = await readFixture(fixtures.caCert);
const cert = await readFixture(fixtures.cert);
const key = await readFixture(fixtures.key);

interface Handshake {
  path: string;
  host: string | undefined;
  protocols: string | undefined;
}
const handshakes: Handshake[] = [];

/** Raw RFC 6455 server: full control over the 101 response. */
const raw = createServer((_req, res) => res.end("not a websocket"));
raw.on("upgrade", (req: IncomingMessage, socket: Socket) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  handshakes.push({ path, host: req.headers.host, protocols: req.headers["sec-websocket-protocol"] as string | undefined });
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  const lines = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`];
  if (path === "/pick-b") lines.push("Sec-WebSocket-Protocol: b");
  if (path === "/pick-unoffered") lines.push("Sec-WebSocket-Protocol: zzz");
  socket.write(lines.join("\r\n") + "\r\n\r\n");
  // one unmasked text frame "hello"
  socket.write(Buffer.from([0x81, 5, ...Buffer.from("hello")]));
  socket.on("error", () => {});
});
onCleanup(() => {
  raw.closeAllConnections();
  raw.close();
});
const rawPort = await new Promise<number>((r) => raw.listen(0, "127.0.0.1", () => r((raw.address() as AddressInfo).port)));

const proxyHits: string[] = [];
const proxy = createServer((req, res) => {
  proxyHits.push(`${req.method} ${req.url}`);
  res.writeHead(502).end();
});
proxy.on("connect", (req, socket: Socket) => {
  proxyHits.push(`CONNECT ${req.url}`);
  socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
});
proxy.on("upgrade", (req, socket: Socket) => {
  proxyHits.push(`UPGRADE ${req.url}`);
  socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
});
onCleanup(() => {
  proxy.closeAllConnections();
  proxy.close();
});
const proxyPort = await new Promise<number>((r) => proxy.listen(0, "127.0.0.1", () => r((proxy.address() as AddressInfo).port)));

const wss = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { cert, key },
  fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
  websocket: {
    open: (ws) => {
      ws.send("tls-hello");
    },
    message: () => {},
  },
});
onCleanup(() => wss.stop(true));

const child = `
const RAW = ${JSON.stringify(`ws://127.0.0.1:${rawPort}`)};
const WSS = ${JSON.stringify(`wss://localhost:${wss.port}`)};
const CA = ${JSON.stringify(ca)};
const out = {};
function connect(url, opts, ms = 3000) {
  return new Promise((resolve) => {
    let ws;
    const res = { url };
    try { ws = new WebSocket(url, opts); } catch (e) { return resolve({ ...res, threw: String(e?.message ?? e) }); }
    const t = setTimeout(() => { res.timeout = true; try { ws.close(); } catch {} resolve(res); }, ms);
    ws.onopen = () => { res.opened = true; res.protocol = ws.protocol; };
    ws.onmessage = (e) => { res.message = String(e.data); clearTimeout(t); ws.close(); resolve(res); };
    ws.onerror = (e) => { res.error = String(e?.message ?? e?.type ?? e); };
    ws.onclose = (e) => { res.close = { code: e.code, reason: e.reason }; clearTimeout(t); resolve(res); };
  });
}
out.controlEnvProxy = await connect("ws://direct.example.test/ctl");
out.controlEnvProxyWss = await connect("wss://direct.example.test/ctl-tls");
out.explicitProxyWs = await connect("ws://explicit.example.test/explicit", { proxy: process.env.HTTP_PROXY });
out.explicitProxyWss = await connect("wss://explicit.example.test/explicit-tls", { proxy: process.env.HTTP_PROXY });
out.hostNoOption = await connect(RAW + "/host-noopt", { headers: { Host: "original.example:8080" } });
out.hostProxyFalse = await connect(RAW + "/host-proxy-false", { headers: { Host: "original.example:8080" }, proxy: false });
out.hostProxyEmpty = await connect(RAW + "/host-proxy-empty", { headers: { Host: "original.example:8080" }, proxy: "" });
out.noSubprotocol = await connect(RAW + "/no-proto", { protocols: ["a", "b"], proxy: false });
out.pickB = await connect(RAW + "/pick-b", { protocols: ["a", "b"], proxy: false });
out.pickUnoffered = await connect(RAW + "/pick-unoffered", { protocols: ["a", "b"], proxy: false });
out.positionalProtocols = await connect(RAW + "/pick-b", ["a", "b"]);
out.wssWithCa = await connect(WSS + "/tls", { tls: { ca: CA }, proxy: false });
out.wssWithoutCa = await connect(WSS + "/tls", { proxy: false });

const Native = WebSocket;
class Wrapped extends Native { constructor(url, opts) { super(url, opts); } }
const ProxyWrapped = new Proxy(Native, { construct(t, args) { return new t(...args); } });
globalThis.WebSocket = Wrapped;
const a = new WebSocket(RAW + "/instanceof-a", { proxy: false });
globalThis.WebSocket = ProxyWrapped;
const b = new WebSocket(RAW + "/instanceof-b", { proxy: false });
out.instanceof = {
  subclass: { instanceofWrapped: a instanceof Wrapped, instanceofNative: a instanceof Native, OPEN: Wrapped.OPEN, CLOSED: Wrapped.CLOSED, name: Wrapped.name },
  proxy: { instanceofProxy: b instanceof ProxyWrapped, instanceofNative: b instanceof Native, OPEN: ProxyWrapped.OPEN, prototypeSame: ProxyWrapped.prototype === Native.prototype, name: ProxyWrapped.name },
};
a.close(); b.close();
console.log("CHILD_RESULT " + JSON.stringify(out));
process.exit(0);
`;

let childOut: Record<string, any> | undefined;
async function childResult(): Promise<Record<string, any>> {
  if (childOut) return childOut;
  const p = `http://127.0.0.1:${proxyPort}`;
  const r = await runBunScript(child, {
    env: { ...process.env, HTTP_PROXY: p, http_proxy: p, HTTPS_PROXY: p, https_proxy: p, ALL_PROXY: p, NO_PROXY: "", no_proxy: "" },
    timeoutMs: 40_000,
  });
  const line = r.stdout.split("\n").find((l) => l.startsWith("CHILD_RESULT "));
  if (!line) throw new Error(`child produced no result: ${r.stderr.slice(-800)}`);
  childOut = JSON.parse(line.slice("CHILD_RESULT ".length));
  return childOut!;
}
const hs = (path: string) => handshakes.find((h) => h.path === path);
const hitsFor = (path: string) => proxyHits.filter((h) => h.includes(path));

// Measured on Deno 2.9.8 with the same env: ws:// sends "GET http://host/path" to HTTP_PROXY
// (even for 127.0.0.1) and wss:// sends "CONNECT host:443" to HTTPS_PROXY.
check("env proxies honored by WebSocket (Deno: yes for ws: and wss:)", async () => {
  const c = await childResult();
  const ws = proxyHits.filter((h) => h.includes("direct.example.test/ctl") || h.startsWith("CONNECT direct.example.test:80"));
  const wssHits = proxyHits.filter((h) => h.startsWith("CONNECT direct.example.test:443"));
  return info({
    wsUsesHttpProxy: ws.length > 0,
    wssUsesHttpsProxy: wssHits.length > 0,
    clients: { ws: c.controlEnvProxy, wss: c.controlEnvProxyWss },
    note: "where Bun skips the env proxy, the WebSocket patch must resolve HTTP(S)_PROXY/NO_PROXY itself and pass { proxy } to match Deno",
  });
});

check("explicit { proxy } option routes WebSocket through a proxy", async () => {
  const c = await childResult();
  const ws = proxyHits.filter((h) => h.includes("explicit.example.test/explicit") || h.startsWith("CONNECT explicit.example.test:80"));
  const wssHits = proxyHits.filter((h) => h.startsWith("CONNECT explicit.example.test:443"));
  assert(ws.length > 0 && wssHits.length > 0, "explicit proxy used for ws: and wss:", { proxyHits, c: [c.explicitProxyWs, c.explicitProxyWss] });
  return { ws, wss: wssHits };
});

check("Host override reaches the server; which option bypasses env proxy", async () => {
  const c = await childResult();
  const variants = {
    // Only path-bearing proxy hits are attributable; a CONNECT tunnel to 127.0.0.1:<port> could be any variant
    // (a proxied variant shows up as a missing serverSaw instead).
    noOption: {
      client: c.hostNoOption,
      serverSaw: hs("/host-noopt"),
      viaProxy: hitsFor("/host-noopt").length > 0 ? true : hs("/host-noopt") ? false : "unknown (server never saw it; possibly a CONNECT tunnel)",
    },
    proxyFalse: { client: c.hostProxyFalse, serverSaw: hs("/host-proxy-false") },
    proxyEmpty: { client: c.hostProxyEmpty, serverSaw: hs("/host-proxy-empty") },
  };
  const direct = Object.entries(variants).filter(([, v]) => v.serverSaw);
  const hostPreserved = direct.filter(([, v]) => v.serverSaw?.host === "original.example:8080").map(([k]) => k);
  assert(hostPreserved.length > 0, "some variant connects directly with the Host override", variants);
  return { directVariants: direct.map(([k]) => k), hostPreserved, variants };
});

// Deno 2.9.8 (measured, same raw server): opens, ws.protocol === "".
check("server selects no subprotocol (client offered a, b) — Deno opens with protocol ''", async () => {
  const c = await childResult();
  const r = c.noSubprotocol;
  assert(r.opened && r.message === "hello", "connection opens like Deno", r);
  return { ...r, offered: hs("/no-proto")?.protocols };
});

check("server selects an offered / unoffered subprotocol", async () => {
  const c = await childResult();
  assert(c.pickB.opened && c.pickB.protocol === "b", "offered protocol is reported", c.pickB);
  return info({ offered: c.pickB, unoffered: c.pickUnoffered, positionalProtocolsArg: c.positionalProtocols });
});

check("instanceof after wrapping globalThis.WebSocket", async () => {
  const c = await childResult();
  const i = c.instanceof;
  assert(i.subclass.instanceofWrapped && i.subclass.instanceofNative && i.subclass.OPEN === 1, "subclass wrapper", i.subclass);
  assert(i.proxy.instanceofProxy && i.proxy.instanceofNative && i.proxy.OPEN === 1, "Proxy wrapper", i.proxy);
  return i;
});

check("wss: with tls.ca trusts a private CA", async () => {
  const c = await childResult();
  assert(c.wssWithCa.message === "tls-hello", "wss with tls.ca", c.wssWithCa);
  return { withCa: c.wssWithCa, withoutCa: c.wssWithoutCa };
});

await done();
