/**
 * B4 — Bun.serve overrides needed for Deno.serve / Deno.upgradeWebSocket parity.
 */
import { connect as netConnect } from "node:net";
import { assert, check, done, fixtures, info, onCleanup, readFixture, row, run, Skip, sleep, which } from "./lib.ts";

row("b04", "Bun.serve (timeouts, body limits, HTTP/2, WS payloads, subprotocols, stop, upgrade orderings)");

const cert = await readFixture(fixtures.cert);
const key = await readFixture(fixtures.key);
const ca = await readFixture(fixtures.caCert);

/** Loose server type: the probes pass options and upgrade data that strict bun-types generics reject. */
interface AnyServer {
  port?: number;
  upgrade(req: Request, opts?: { data?: unknown; headers?: Record<string, string> }): boolean;
  stop(force?: boolean): Promise<void>;
}
function serve(opts: Record<string, unknown>): AnyServer {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", ...opts } as any) as AnyServer;
  onCleanup(() => s.stop(true));
  return s;
}

/** Raw HTTP/1.1 exchange: returns the response head and up to `extraMs` of following bytes. */
function rawRequest(port: number, request: string, extraMs = 300): Promise<{ head: string; rest: Buffer; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let headEnd = -1;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      sock.destroy();
      const head = headEnd >= 0 ? buf.subarray(0, headEnd).toString() : buf.toString();
      resolve({ head, rest: headEnd >= 0 ? buf.subarray(headEnd + 4) : Buffer.alloc(0), closed });
    };
    sock.on("connect", () => sock.write(request));
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (headEnd < 0) {
        headEnd = buf.indexOf("\r\n\r\n");
        if (headEnd >= 0) timer = setTimeout(finish, extraMs);
      }
    });
    sock.on("end", () => {
      closed = true;
      finish();
    });
    sock.on("error", (e) => (headEnd >= 0 ? finish() : reject(e)));
    setTimeout(finish, 5000);
  });
}

const wsUpgradeRequest = (path: string, protocols?: string) =>
  [
    `GET ${path} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    ...(protocols ? [`Sec-WebSocket-Protocol: ${protocols}`] : []),
    "",
    "",
  ].join("\r\n");

const header = (head: string, name: string) =>
  head
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    ?.slice(name.length + 1)
    .trim();

// --- idle timeout ---------------------------------------------------------------

check(
  "idleTimeout: stalled stream and slow (long-poll) handler stalled 20 s (default 10 s + coarse timer ≈ 12 s), default vs idleTimeout: 0",
  async () => {
    const slowStream = () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(new TextEncoder().encode("first\n"));
            await sleep(20_000);
            try {
              c.enqueue(new TextEncoder().encode("second\n"));
              c.close();
            } catch {
              // stream cancelled because the connection was closed
            }
          },
        }),
      );
    const slowHandler = async () => {
      await sleep(20_000);
      return new Response("late");
    };
    const read = async (port: number) => {
      const t0 = performance.now();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        const body = await res.text();
        return { status: res.status, body, ms: Math.round(performance.now() - t0) };
      } catch (e) {
        return { error: (e as Error).message, ms: Math.round(performance.now() - t0) };
      }
    };
    const [streamDefault, streamOff, handlerDefault, handlerOff] = await Promise.all([
      read(serve({ fetch: slowStream }).port!),
      read(serve({ idleTimeout: 0, fetch: slowStream }).port!),
      read(serve({ fetch: slowHandler }).port!),
      read(serve({ idleTimeout: 0, fetch: slowHandler }).port!),
    ]);
    const ok = (r: { body?: string }, body: string) => r.body === body;
    assert(ok(streamOff, "first\nsecond\n") && ok(handlerOff, "late"), "idleTimeout:0 completes both", { streamOff, handlerOff });
    return {
      streamDefault,
      streamOff,
      handlerDefault,
      handlerOff,
      defaultCutsStalledStream: !ok(streamDefault, "first\nsecond\n"),
      defaultCutsSlowHandler: !ok(handlerDefault, "late"),
    };
  },
  { timeoutMs: 50_000 },
);

// --- request body size ----------------------------------------------------------

const MiB = 1024 * 1024;
async function postBody(port: number, size: number, chunked: boolean): Promise<{ status?: number; body?: string; error?: string }> {
  try {
    let body: RequestInit["body"];
    if (chunked) {
      let sent = 0;
      body = new ReadableStream({
        pull(c) {
          if (sent >= size) return c.close();
          const n = Math.min(MiB, size - sent);
          c.enqueue(new Uint8Array(n));
          sent += n;
        },
      });
    } else {
      body = new Uint8Array(size);
    }
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body, duplex: "half" } as RequestInit);
    return { status: res.status, body: await res.text() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
const countBody = async (req: Request) => {
  let n = 0;
  for await (const chunk of req.body!) n += (chunk as Uint8Array).byteLength;
  return new Response(String(n));
};

check(
  "maxRequestBodySize: default rejects 129 MiB; raised limit accepts it",
  async () => {
    const size = 129 * MiB;
    const def = serve({ fetch: countBody });
    const big = serve({ maxRequestBodySize: Number.MAX_SAFE_INTEGER, fetch: countBody });
    const results = {
      defaultFixed: await postBody(def.port!, size, false),
      defaultChunked: await postBody(def.port!, size, true),
      raisedFixed: await postBody(big.port!, size, false),
      raisedChunked: await postBody(big.port!, size, true),
    };
    let infinityAccepted: unknown;
    try {
      const inf = serve({ maxRequestBodySize: Number.POSITIVE_INFINITY, fetch: countBody });
      infinityAccepted = await postBody(inf.port!, size, true);
    } catch (e) {
      infinityAccepted = `serve() threw: ${(e as Error).message}`;
    }
    assert(results.raisedFixed.body === String(size) && results.raisedChunked.body === String(size), "raised limit accepts 129 MiB", results);
    return { ...results, infinityAccepted };
  },
  { timeoutMs: 60_000 },
);

// --- HTTP/2 + HTTP/1.1 upgrade on one TLS server ---------------------------------

/** HTTP/2 GET through node:http2; mirrors curl's `-w "\\n%{http_version}"` output shape. */
async function h2ViaNode(port: number, caPem: string): Promise<{ stdout: string; via: string; alpn?: string; error?: string }> {
  const http2 = await import("node:http2");
  return await new Promise((resolve) => {
    const client = http2.connect(`https://localhost:${port}`, { ca: caPem });
    const timer = setTimeout(() => {
      client.destroy();
      resolve({ stdout: "", via: "node:http2", error: "timeout" });
    }, 10_000);
    client.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout: "", via: "node:http2", error: String(e) });
    });
    const req = client.request({ ":path": "/" });
    // A failed connection also cancels the pending stream, which emits its own
    // 'error'; unhandled, it would be an uncaught exception that kills the probe.
    req.on("error", (e) => {
      clearTimeout(timer);
      client.destroy();
      resolve({ stdout: "", via: "node:http2", error: String(e) });
    });
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (body += d));
    req.on("end", () => {
      clearTimeout(timer);
      const alpn = client.alpnProtocol;
      client.close();
      resolve({ stdout: `${body}\n${alpn === "h2" ? "2" : String(alpn)}`, via: "node:http2", alpn });
    });
    req.end();
  });
}

check(
  "http2: true serves HTTP/2 (ALPN) and HTTP/1.1 WebSocket upgrades on one server",
  async () => {
    const curl = which("curl");
    let srv: AnyServer;
    try {
      srv = serve({
        tls: { cert, key },
        http2: true,
        fetch: (req: Request, s: AnyServer) => (s.upgrade(req) ? undefined : new Response("h-ok")),
        websocket: { open: (ws: { send(m: string): void }) => ws.send("ws-ok"), message() {} },
      });
    } catch (e) {
      throw new Error(`serve({ http2: true }) threw: ${(e as Error).message}`);
    }
    let h2: unknown = "curl not installed";
    if (curl) {
      const r = await run([curl, "-sS", "--http2", "--cacert", fixtures.caCert, "-w", "\\n%{http_version}", `https://localhost:${srv.port}/`], { timeoutMs: 10_000 });
      h2 = { stdout: r.stdout.trim(), stderr: r.stderr.trim(), exit: r.exitCode };
    }
    // The Windows runner's curl.exe is built without HTTP/2; use node:http2 as the client there.
    if (!curl || /does not support/i.test((h2 as { stderr?: string }).stderr ?? "")) {
      h2 = await h2ViaNode(srv.port!, ca);
    }
    const ws = await new Promise<string>((resolve) => {
      const sock = new WebSocket(`wss://localhost:${srv.port}/`, { tls: { ca } } as any);
      const t = setTimeout(() => resolve("timeout"), 5000);
      sock.onmessage = (e) => {
        clearTimeout(t);
        sock.close();
        resolve(String(e.data));
      };
      sock.onerror = (e) => {
        clearTimeout(t);
        resolve(`error: ${(e as ErrorEvent).message ?? e.type}`);
      };
    });
    const httpVersion = String((h2 as { stdout: string }).stdout).split("\n").at(-1);
    assert(httpVersion === "2", "HTTP/2 negotiated", h2);
    assert(ws === "ws-ok", "HTTP/1.1 WebSocket upgrade on the same server", ws);
    return { h2client: h2, websocket: ws };
  },
  { timeoutMs: 20_000 },
);

// --- 64 MiB WebSocket message ---------------------------------------------------

check(
  "64 MiB WebSocket message with raised maxPayloadLength (default 16 MiB rejects)",
  async () => {
    const mk = (maxPayloadLength?: number) =>
      serve({
        fetch: (req: Request, s: AnyServer) => (s.upgrade(req) ? undefined : new Response("no")),
        websocket: {
          ...(maxPayloadLength ? { maxPayloadLength } : {}),
          message(ws: { send(m: string): void }, m: string | Buffer) {
            ws.send(String(typeof m === "string" ? m.length : m.byteLength));
          },
        },
      });
    const send = (port: number, size: number) =>
      new Promise<unknown>((resolve) => {
        const sock = new WebSocket(`ws://127.0.0.1:${port}/`);
        const t = setTimeout(() => resolve("timeout"), 20_000);
        sock.onopen = () => sock.send(new Uint8Array(size));
        sock.onmessage = (e) => {
          clearTimeout(t);
          sock.close();
          resolve({ echoedLength: Number(e.data) });
        };
        sock.onclose = (e) => {
          clearTimeout(t);
          resolve({ closed: e.code, reason: e.reason });
        };
      });
    const big = await send(mk(128 * MiB).port!, 64 * MiB);
    const def = await send(mk().port!, 64 * MiB);
    assert((big as { echoedLength?: number }).echoedLength === 64 * MiB, "64 MiB accepted", big);
    return { raised: big, default: def };
  },
  { timeoutMs: 60_000 },
);

// --- Sec-WebSocket-Protocol -----------------------------------------------------

check("Sec-WebSocket-Protocol: default echo vs explicit decline (empty header)", async () => {
  const srv = serve({
    fetch(req: Request, s: AnyServer) {
      const path = new URL(req.url).pathname;
      const headers = path === "/decline" ? { "Sec-WebSocket-Protocol": "" } : path === "/pick-b" ? { "Sec-WebSocket-Protocol": "b" } : undefined;
      return s.upgrade(req, headers ? { headers } : undefined) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { message() {} },
  });
  const def = await rawRequest(srv.port!, wsUpgradeRequest("/default", "a, b"));
  const dec = await rawRequest(srv.port!, wsUpgradeRequest("/decline", "a, b"));
  const pick = await rawRequest(srv.port!, wsUpgradeRequest("/pick-b", "a, b"));
  const summary = (r: { head: string }) => ({ status: r.head.split("\r\n")[0], protocol: header(r.head, "Sec-WebSocket-Protocol") ?? null });
  const out = { default: summary(def), decline: summary(dec), pickB: summary(pick) };
  assert(out.decline.status?.includes("101") && (out.decline.protocol === null || out.decline.protocol === ""), "empty header declines", out);
  assert(out.pickB.protocol === "b", "explicit pick", out);
  return { ...out, defaultAutoEchoes: out.default.protocol !== null };
});

// --- stop() drain ---------------------------------------------------------------

check("stop() drains in-flight requests and refuses new connections", async () => {
  const srv = serve({
    async fetch() {
      await sleep(800);
      return new Response("slow-done");
    },
  });
  const port = srv.port!;
  const inflight = fetch(`http://127.0.0.1:${port}/`).then(
    async (r) => ({ body: await r.text() }),
    (e) => ({ error: (e as Error).message }),
  );
  await sleep(150);
  const stopped = srv.stop();
  let after: unknown;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    after = { status: r.status, body: await r.text() };
  } catch (e) {
    after = { error: (e as Error).message };
  }
  const first = await inflight;
  const t0 = performance.now();
  await stopped;
  assert((first as { body?: string }).body === "slow-done", "in-flight request completed", first);
  assert((after as { error?: string }).error, "new request refused after stop()", after);
  return { inflight: first, afterStop: after, stopResolvedAfterMs: Math.round(performance.now() - t0) };
});

// --- upgrade orderings ----------------------------------------------------------

check("upgrade orderings: after await; then throw; then return another Response", async () => {
  const events: string[] = [];
  const srv = serve({
    async fetch(req: Request, s: AnyServer) {
      const path = new URL(req.url).pathname;
      if (path === "/after-await") {
        await sleep(50);
        return s.upgrade(req, { data: path }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      if (path === "/then-throw") {
        s.upgrade(req, { data: path });
        throw new Error("boom after upgrade");
      }
      if (path === "/then-response") {
        const ok = s.upgrade(req, { data: path });
        return new Response(`other response (upgrade returned ${ok})`, { status: 403 });
      }
      if (path === "/twice") {
        const a = s.upgrade(req, { data: path });
        let b: unknown;
        try {
          b = s.upgrade(req, { data: path });
        } catch (e) {
          b = `threw: ${(e as Error).message}`;
        }
        events.push(`twice: first=${a} second=${b}`);
        return undefined;
      }
      if (path === "/not-upgrade") {
        let r: unknown;
        try {
          r = s.upgrade(req);
        } catch (e) {
          r = `threw: ${(e as Error).message}`;
        }
        return new Response(`upgrade on plain GET → ${String(r)}`);
      }
      return new Response("?");
    },
    error(e: Error) {
      events.push(`error handler: ${e.message}`);
      return new Response("from error handler", { status: 500 });
    },
    websocket: {
      open(ws: { data: string; send(m: string): void }) {
        events.push(`open ${ws.data}`);
        ws.send(`hello ${ws.data}`);
      },
      close(ws: { data: string }, code: number) {
        events.push(`close ${ws.data} ${code}`);
      },
      message() {},
    },
  });
  const port = srv.port!;
  const summary = (r: { head: string; rest: Buffer; closed: boolean }) => ({
    status: r.head.split("\r\n")[0],
    firstFrameText: r.rest.length > 2 ? r.rest.subarray(2, 2 + (r.rest[1]! & 0x7f)).toString() : null,
    closedByServer: r.closed,
  });
  const afterAwait = summary(await rawRequest(port, wsUpgradeRequest("/after-await")));
  const thenThrow = summary(await rawRequest(port, wsUpgradeRequest("/then-throw")));
  const thenResponse = summary(await rawRequest(port, wsUpgradeRequest("/then-response")));
  const twice = summary(await rawRequest(port, wsUpgradeRequest("/twice")));
  const plain = await (await fetch(`http://127.0.0.1:${port}/not-upgrade`)).text();
  await sleep(200);
  assert(afterAwait.status?.includes("101") && afterAwait.firstFrameText === "hello /after-await", "upgrade after await works", afterAwait);
  return info({ afterAwait, thenThrow, thenResponse, twice, upgradeOnPlainGet: plain, serverEvents: events });
});

await done();
