/**
 * B2 — fetch client options needed by Deno.createHttpClient / fetch({ client }).
 *  (a) tls.ca: added to the default roots, or replacing them?
 *  (b) direct-TCP pattern (Swamp direct_client.ts): Host preserved, env proxy ignored
 *      with `proxy: false`, streaming bodies both ways, redirects.
 *  (c) Bun.FetchSession: connection pools isolated per session.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { assert, check, done, fixtures, hasNetwork, info, onCleanup, readFixture, row, runBunScript, Skip } from "./lib.ts";

row("b02", "fetch client options (tls.ca, direct TCP, FetchSession)");

const ca = await readFixture(fixtures.caCert);
const cert = await readFixture(fixtures.cert);
const key = await readFixture(fixtures.key);

// --- servers -----------------------------------------------------------------

interface Seen {
  path: string;
  rawUrl: string;
  host: string | undefined;
  remotePort: number;
  te?: string;
  cl?: string;
  bytes?: number;
  chunkTimes?: number[];
}
const seen: Seen[] = [];

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const srv = createServer(handler);
  onCleanup(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));
}

const originPort = await listen((req, res) => {
  const rec: Seen = {
    path: new URL(req.url ?? "/", "http://x").pathname,
    rawUrl: req.url ?? "",
    host: req.headers.host,
    remotePort: req.socket.remotePort ?? -1,
    te: req.headers["transfer-encoding"],
    cl: req.headers["content-length"],
  };
  seen.push(rec);
  if (rec.path === "/upload") {
    const t0 = performance.now();
    rec.bytes = 0;
    rec.chunkTimes = [];
    req.on("data", (c: Buffer) => {
      rec.bytes! += c.length;
      rec.chunkTimes!.push(Math.round(performance.now() - t0));
    });
    req.on("end", () => res.end(JSON.stringify({ bytes: rec.bytes })));
    return;
  }
  if (rec.path === "/stream") {
    res.writeHead(200, { "content-type": "text/plain" });
    let i = 0;
    const iv = setInterval(() => {
      res.write(`chunk${i}\n`);
      if (++i === 4) {
        clearInterval(iv);
        res.end();
      }
    }, 250);
    return;
  }
  if (rec.path === "/redir-rel") {
    res.writeHead(302, { location: "/final-rel" });
    return res.end();
  }
  if (rec.path === "/redir-abs") {
    res.writeHead(302, { location: "http://original.example:8080/final-abs" });
    return res.end();
  }
  res.end(`origin:${rec.path}`);
});

const proxyHits: { rawUrl: string; host: string | undefined; method: string | undefined }[] = [];
const proxyHitsFor = (path: string) => proxyHits.filter((h) => new URL(h.rawUrl, "http://x").pathname === path);
const proxyPort = await listen((req, res) => {
  proxyHits.push({ rawUrl: req.url ?? "", host: req.headers.host, method: req.method });
  res.end("via-proxy");
});

// --- (a) tls.ca --------------------------------------------------------------

const https = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: { cert, key }, fetch: () => new Response("tls-ok") });
onCleanup(() => https.stop(true));
const httpsUrl = `https://localhost:${https.port}/`;

check("tls.ca trusts a private CA", async () => {
  let withoutCa: string;
  try {
    await fetch(httpsUrl);
    withoutCa = "succeeded (unexpected)";
  } catch (e) {
    withoutCa = `rejected: ${(e as Error).message}`;
  }
  const res = await fetch(httpsUrl, { tls: { ca } });
  const body = await res.text();
  assert(body === "tls-ok", "fetch with tls.ca", body);
  return { withoutCa, withCa: body };
});

check("tls.ca adds to or replaces the default roots", async () => {
  if (!(await hasNetwork())) throw new Skip("network: https://example.com unreachable");
  try {
    const res = await fetch("https://example.com/", { tls: { ca }, signal: AbortSignal.timeout(8000) });
    await res.arrayBuffer();
    return info({ caReplacesDefaultRoots: false, note: "public site still verifies with tls.ca set → additive" });
  } catch (e) {
    const message = (e as Error).message;
    const code = String((e as { code?: unknown }).code ?? "");
    // Only a verification failure says the roots were replaced; anything else (timeout, reset) is inconclusive.
    // A hostname/altname mismatch mentions "certificate" too but says nothing about which roots are trusted.
    const certFailure = /certificate|issuer|verify|self[- ]signed/i.test(message) || /CERT|ISSUER/i.test(code);
    if (!certFailure || /altname|hostname/i.test(`${message} ${code}`)) {
      return info({ caReplacesDefaultRoots: "inconclusive", error: message, code, note: "public fetch failed for a non-certificate reason" });
    }
    return info({
      caReplacesDefaultRoots: true,
      error: message,
      note: "tls.ca replaces roots; shim must pass [...tls.rootCertificates, ...caCerts] to match Deno's additive caCerts",
    });
  }
});

check("tls.ca = [...tls.rootCertificates, privateCA] works for both", async () => {
  const { rootCertificates } = await import("node:tls");
  const combined = [...rootCertificates, ca];
  const priv = await (await fetch(httpsUrl, { tls: { ca: combined } })).text();
  let pub: string = "skipped (no network)";
  if (await hasNetwork()) {
    const r = await fetch("https://example.com/", { tls: { ca: combined }, signal: AbortSignal.timeout(8000) });
    pub = `status ${r.status}`;
    await r.arrayBuffer();
  }
  assert(priv === "tls-ok", "private CA via combined list", priv);
  return { rootCertificates: rootCertificates.length, private: priv, public: pub };
});

// --- (b) direct TCP, run in a child with proxy env vars set --------------------

const child = `
const ORIGIN = ${JSON.stringify(`http://127.0.0.1:${originPort}`)};
const HOST = "original.example:8080";
const out = {};
async function attempt(name, fn) {
  try { out[name] = await fn(); } catch (e) { out[name] = { error: String(e?.message ?? e), code: e?.code }; }
}
await attempt("controlViaEnvProxy", async () => {
  const r = await fetch("http://direct.example.test/ctl");
  return { status: r.status, body: await r.text() };
});
await attempt("controlLoopbackNoOption", async () => {
  const r = await fetch(ORIGIN + "/loopback-default");
  return { status: r.status, body: await r.text() };
});
await attempt("direct", async () => {
  const r = await fetch(ORIGIN + "/direct?x=1", { headers: { Host: HOST }, proxy: false });
  return { status: r.status, body: await r.text() };
});
await attempt("upload", async () => {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream({
    async pull(c) {
      if (i === 3) return c.close();
      await Bun.sleep(200);
      c.enqueue(enc.encode("x".repeat(1000)));
      i++;
    },
  });
  const r = await fetch(ORIGIN + "/upload", { method: "POST", body, duplex: "half", headers: { Host: HOST }, proxy: false });
  return { status: r.status, body: await r.text() };
});
await attempt("streamResponse", async () => {
  const t0 = performance.now();
  const r = await fetch(ORIGIN + "/stream", { headers: { Host: HOST }, proxy: false });
  const times = [];
  for await (const chunk of r.body) times.push(Math.round(performance.now() - t0));
  return { status: r.status, chunkArrivalMs: times };
});
await attempt("redirectRelative", async () => {
  const r = await fetch(ORIGIN + "/redir-rel", { headers: { Host: HOST }, proxy: false });
  return { status: r.status, url: r.url, redirected: r.redirected, body: await r.text() };
});
await attempt("redirectAbsolute", async () => {
  const r = await fetch(ORIGIN + "/redir-abs", { headers: { Host: HOST }, proxy: false, signal: AbortSignal.timeout(5000) });
  return { status: r.status, url: r.url, body: await r.text() };
});
await attempt("redirectManual", async () => {
  const r = await fetch(ORIGIN + "/redir-abs", { headers: { Host: HOST }, proxy: false, redirect: "manual" });
  return { status: r.status, location: r.headers.get("location") };
});
await attempt("sessions", async () => {
  const s1 = new Bun.FetchSession();
  const s2 = new Bun.FetchSession();
  for (const [tag, f] of [["s1a", s1.fetch], ["s1b", s1.fetch], ["s2a", s2.fetch], ["plainA", fetch], ["plainB", fetch], ["s1c", (u, i) => fetch(u, { ...i, session: s1 })]]) {
    const r = await f(ORIGIN + "/session-" + tag, { proxy: false });
    await r.text();
  }
  s1.close(); s2.close();
  return "ok";
});
await attempt("sessionProxyFalse", async () => {
  const s = new Bun.FetchSession({ proxy: false });
  const r = await s.fetch(ORIGIN + "/session-proxy-false", { headers: { Host: HOST } });
  return { status: r.status, body: await r.text() };
});
console.log("CHILD_RESULT " + JSON.stringify(out));
`;

let childOut: Record<string, any> | undefined;
async function childResult(): Promise<Record<string, any>> {
  if (childOut) return childOut;
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const r = await runBunScript(child, {
    env: { ...process.env, HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: "", no_proxy: "" },
    timeoutMs: 30_000,
  });
  const line = r.stdout.split("\n").find((l) => l.startsWith("CHILD_RESULT "));
  if (!line) throw new Error(`child produced no result: ${r.stderr.slice(-800)}`);
  childOut = JSON.parse(line.slice("CHILD_RESULT ".length));
  return childOut!;
}

const seenAt = (path: string) => seen.filter((s) => s.path === path);

check("env proxy is honored without an option (control)", async () => {
  const c = await childResult();
  const viaProxy = proxyHits.some((h) => h.rawUrl.includes("direct.example.test/ctl"));
  const loopbackViaProxy = proxyHitsFor("/loopback-default").length > 0;
  assert(viaProxy, "control request should reach the env proxy (else the proxy:false test proves nothing)", { c: c.controlViaEnvProxy, proxyHits });
  return { control: c.controlViaEnvProxy, loopbackWithoutOption: loopbackViaProxy ? "went via env proxy" : "went direct" };
});

check("direct TCP: Host preserved, proxy:false bypasses env proxy", async () => {
  const c = await childResult();
  const s = seenAt("/direct")[0];
  const leaked = proxyHitsFor("/direct");
  assert(c.direct?.body === "origin:/direct", "direct response", c.direct);
  assert(s?.host === "original.example:8080", "Host header preserved", s);
  assert(leaked.length === 0, "no proxy hit", leaked);
  return { response: c.direct, originSaw: s };
});

check("direct TCP: streaming request body (duplex: half)", async () => {
  const c = await childResult();
  const s = seenAt("/upload")[0];
  assert(c.upload?.body === JSON.stringify({ bytes: 3000 }), "server received the full body", { c: c.upload, s });
  const times = s?.chunkTimes ?? [];
  assert(times.length >= 2 && times.at(-1)! - times[0]! >= 250, "body arrived incrementally", s);
  return { originSaw: s };
});

check("direct TCP: streaming response body", async () => {
  const c = await childResult();
  const t = c.streamResponse?.chunkArrivalMs as number[] | undefined;
  assert(t && t.length >= 2 && t.at(-1)! - t[0]! >= 400, "chunks arrived incrementally", c.streamResponse);
  return c.streamResponse;
});

check("direct TCP: redirects", async () => {
  const c = await childResult();
  const relFinal = seenAt("/final-rel")[0];
  return info({
    relative: { client: c.redirectRelative, followUpHostSeen: relFinal?.host ?? "(not received)" },
    absoluteToOriginalHost: c.redirectAbsolute,
    manual: c.redirectManual,
    note: "Deno's proxy.transport=tcp sends every hop to the fixed endpoint; Bun resolves the redirect target itself, so the shim must use redirect:'manual' and follow hops",
  });
});

check("FetchSession isolates connection pools", async () => {
  const c = await childResult();
  assert(c.sessions === "ok", "session requests", c.sessions);
  const port = (tag: string) => seenAt(`/session-${tag}`)[0]?.remotePort;
  const p = { s1a: port("s1a"), s1b: port("s1b"), s1c: port("s1c"), s2a: port("s2a"), plainA: port("plainA"), plainB: port("plainB") };
  assert(p.s1a === p.s1b, "same session reuses its connection", p);
  assert(p.s1a === p.s1c, "fetch(url, { session }) shares the session pool", p);
  assert(p.s2a !== p.s1a && p.plainA !== p.s1a && p.plainA !== p.s2a, "sessions and plain fetch don't share connections", p);
  return p;
});

check("FetchSession({ proxy: false }) bypasses env proxy", async () => {
  const c = await childResult();
  const leaked = proxyHitsFor("/session-proxy-false");
  const s = seenAt("/session-proxy-false")[0];
  assert(!c.sessionProxyFalse?.error, "constructor/fetch succeeded", c.sessionProxyFalse);
  assert(leaked.length === 0 && s, "reached origin directly", { leaked, s });
  return { response: c.sessionProxyFalse, hostSeen: s?.host };
});

await done();
