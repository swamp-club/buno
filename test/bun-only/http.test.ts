// Bun-only HTTP checks (items 25–27): the upgradeWebSocket lifetime edge
// cases where Deno 2.9.8 itself hangs or stops serving (so no differential
// test is possible), mTLS, HTTP/2, and the fetch / WebSocket global patches.

import { afterEach, describe, expect, test } from "bun:test";
import { connect as h2connect } from "node:http2";
import { Deno, installDenoGlobal, uninstallDenoGlobal } from "../../src/index.ts";
import { formatOsErrorMessage } from "../../src/errors.ts";
import { environmentProxy } from "../../src/globals/websocket.ts";
import { fetchError, webSocketError } from "../../src/http/network_errors.ts";
import { RemoteModuleCache } from "../../src/imports/remote.ts";
import { caCert, clientCert, clientKey, serverCert, serverKey } from "../differential/_tls.ts";

const g = globalThis as Record<string, unknown>;

afterEach(() => {
  uninstallDenoGlobal();
  delete g.Deno;
});

type Handler = (req: Request) => Response | Promise<Response>;

function listen(handler: Handler) {
  return Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, handler) as unknown as {
    addr: { port: number };
    shutdown(): Promise<void>;
  };
}

function closeOf(ws: WebSocket): Promise<[number, boolean]> {
  return new Promise((resolve) => ws.addEventListener("close", (e) => resolve([e.code, e.wasClean]), { once: true }));
}

describe("upgradeWebSocket lifetime", () => {
  for (const mode of ["throw", "other"] as const) {
    test(`upgrade then ${mode === "throw" ? "throw" : "return another response"}: socket disposed, server keeps serving`, async () => {
      const serverEvents: string[] = [];
      const origError = console.error;
      console.error = () => {};
      const server = listen(async (req) => {
        if (new URL(req.url).pathname === "/plain") return new Response("still serving");
        const { socket } = Deno.upgradeWebSocket(req);
        socket.onopen = () => serverEvents.push("open");
        socket.onerror = () => serverEvents.push("error");
        socket.onclose = (e) => serverEvents.push(`close:${e.code}:${e.wasClean}`);
        if (mode === "throw") throw new Error("after upgrade");
        return new Response("not the upgrade response");
      });
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
        const [code] = await closeOf(ws);
        expect(code).toBe(1011);
        expect(serverEvents).toEqual(["error", "close:1006:false"]);
        const r = await fetch(`http://127.0.0.1:${server.addr.port}/plain`);
        expect(await r.text()).toBe("still serving");
      } finally {
        console.error = origError;
        await server.shutdown();
      }
    });
  }

  test("close() before open closes the connection without an open event", async () => {
    const serverEvents: string[] = [];
    const server = listen((req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => serverEvents.push("open");
      socket.onclose = (e) => serverEvents.push(`close:${e.code}`);
      socket.close(4000, "early");
      expect(socket.readyState).toBe(WebSocket.CLOSING);
      return response;
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
      const [code] = await closeOf(ws);
      expect(code).toBe(4000);
      await Bun.sleep(20);
      expect(serverEvents).toEqual(["close:4000"]);
    } finally {
      await server.shutdown();
    }
  });

  test("a second upgrade of the same request throws Http", async () => {
    let second: unknown;
    const server = listen((req) => {
      const { response } = Deno.upgradeWebSocket(req);
      try {
        Deno.upgradeWebSocket(req);
      } catch (e) {
        second = e;
      }
      return response;
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
      await new Promise((r) => (ws.onopen = r));
      ws.close();
      expect(second).toBeInstanceOf(Deno.errors.Http);
    } finally {
      await server.shutdown();
    }
  });

  test("upgradeWebSocket outside Deno.serve returns a socket that never opens", () => {
    const req = new Request("http://x/", {
      headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    const { socket, response } = Deno.upgradeWebSocket(req);
    expect(response.status).toBe(101);
    expect(response.headers.get("sec-websocket-accept")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    expect(socket.readyState).toBe(WebSocket.CONNECTING);
  });
});

describe("serve transport", () => {
  test("HTTP/2 prior knowledge on a cleartext server, HTTP/1.1 alongside", async () => {
    const server = listen((req) => new Response(`hello ${new URL(req.url).pathname}`));
    try {
      const session = h2connect(`http://127.0.0.1:${server.addr.port}`);
      const body = await new Promise<string>((resolve, reject) => {
        const req = session.request({ ":path": "/h2" });
        let data = "";
        req.setEncoding("utf8");
        req.on("data", (c) => (data += c));
        req.on("end", () => resolve(data));
        req.on("error", reject);
        req.end();
      });
      session.close();
      expect(body).toBe("hello /h2");
      expect(await (await fetch(`http://127.0.0.1:${server.addr.port}/h1`)).text()).toBe("hello /h1");
    } finally {
      await server.shutdown();
    }
  });
});

describe("HttpClient", () => {
  test("mTLS: the client certificate is presented", async () => {
    installDenoGlobal({ force: true });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: serverCert, key: serverKey, ca: caCert, requestCert: true, rejectUnauthorized: true },
      fetch: () => new Response("mutual"),
    });
    const withCert = Deno.createHttpClient({ caCerts: [caCert], cert: clientCert, key: clientKey });
    const withoutCert = Deno.createHttpClient({ caCerts: [caCert] });
    try {
      const r = await fetch(`https://localhost:${server.port}/`, { client: withCert } as RequestInit);
      expect(await r.text()).toBe("mutual");
      await expect(fetch(`https://localhost:${server.port}/`, { client: withoutCert } as RequestInit)).rejects.toThrow();
    } finally {
      withCert.close();
      withoutCert.close();
      server.stop(true);
    }
  });

  test("SOCKS5 and vsock proxies are accepted, then NotSupported when used", async () => {
    installDenoGlobal();
    const socks = Deno.createHttpClient({ proxy: { url: "socks5://127.0.0.1:1" } });
    const vsock = Deno.createHttpClient({ proxy: { transport: "vsock", cid: 3, port: 1 } } as never);
    await expect(fetch("http://x/", { client: socks } as RequestInit)).rejects.toBeInstanceOf(Deno.errors.NotSupported);
    await expect(fetch("http://x/", { client: vsock } as RequestInit)).rejects.toBeInstanceOf(Deno.errors.NotSupported);
  });

  test("caCerts keep the default roots (Bun's tls.ca replaces them)", async () => {
    const { clientSettings } = await import("../../src/http/client.ts");
    const tls = await import("node:tls");
    // The default set includes NODE_EXTRA_CA_CERTS, which rootCertificates omits.
    const defaults = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates?.("default") ??
      tls.rootCertificates;
    const c = Deno.createHttpClient({ caCerts: [caCert] });
    const ca = clientSettings(c).tls!.ca as string[];
    expect(ca.length).toBe(defaults.length + 1);
    const { X509Certificate } = await import("node:crypto");
    expect(new X509Certificate(ca.at(-1)!).fingerprint256).toBe(new X509Certificate(caCert).fingerprint256);
    c.close();
  });
});

describe("global patches", () => {
  test("fetch and WebSocket are patched and restored", () => {
    const fetchBefore = globalThis.fetch;
    const wsBefore = globalThis.WebSocket;
    installDenoGlobal({ force: true });
    expect(globalThis.fetch).not.toBe(fetchBefore);
    expect(globalThis.WebSocket).not.toBe(wsBefore);
    expect(typeof (globalThis.fetch as unknown as { preconnect?: unknown }).preconnect).toBe("function");
    uninstallDenoGlobal();
    expect(globalThis.fetch).toBe(fetchBefore);
    expect(globalThis.WebSocket).toBe(wsBefore);
  });

  test("patchFetch / patchWebSocket: false leave the globals alone", () => {
    const fetchBefore = globalThis.fetch;
    const wsBefore = globalThis.WebSocket;
    installDenoGlobal({ force: true, patchFetch: false, patchWebSocket: false });
    expect(globalThis.fetch).toBe(fetchBefore);
    expect(globalThis.WebSocket).toBe(wsBefore);
  });

  test("a fetch patched before buno's may copy its init", async () => {
    const native = globalThis.fetch;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => Response.json([req.method, req.headers.get("x-a"), await req.text()]) });
    globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => native(input, { ...init }), native);
    try {
      installDenoGlobal({ force: true });
      const send = async (init: RequestInit) => (await fetch(server.url, init)).json();
      expect(await send({ method: "POST", body: "text", headers: { "x-a": "1" } })).toEqual(["POST", "1", "text"]);
      expect(await send({ method: "PURGE", headers: { "x-a": "1" } })).toEqual(["PURGE", "1", ""]);
    } finally {
      uninstallDenoGlobal();
      globalThis.fetch = native;
      await server.stop(true);
    }
  });

  test("Bun's own fetch options work for a path that starts with two slashes", async () => {
    installDenoGlobal({ force: true });
    const zipped = Bun.gzipSync("hello");
    const paths: string[] = [];
    await using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        paths.push(new URL(req.url).pathname);
        return req.url.endsWith("gz") ? new Response(zipped, { headers: { "content-encoding": "gzip" } }) : new Response("object");
      },
    });
    for (const path of ["gz", "/gz"]) {
      expect(await (await fetch(`${server.url}${path}`, { decompress: false } as RequestInit)).bytes()).toEqual(zipped);
    }
    const s3 = { endpoint: server.url.origin, accessKeyId: "a", secretAccessKey: "b" };
    for (const key of ["key", "/key"]) expect(await (await fetch(`s3://bucket/${key}`, { s3 } as RequestInit)).text()).toBe("object");
    expect(paths).toEqual(["/gz", "//gz", "/bucket/key", "/bucket/key"]);
  });

  test("requests Bun creates are instances of the patched Request", async () => {
    installDenoGlobal({ force: true });
    let seen: [boolean, boolean] | undefined;
    const server = listen((req) => {
      seen = [req instanceof Request, req.constructor === Request];
      return new Response("ok");
    });
    try {
      const res = await fetch(new URL(`http://127.0.0.1:${server.addr.port}/`));
      expect(await res.text()).toBe("ok");
      expect(seen).toEqual([true, true]);
    } finally {
      await server.shutdown();
    }
  });

  test("the patched WebSocket keeps instanceof, statics and subclassing", async () => {
    const native = globalThis.WebSocket;
    installDenoGlobal({ force: true });
    const Patched = globalThis.WebSocket;
    expect(Patched.prototype).toBe(native.prototype);
    expect([Patched.CONNECTING, Patched.OPEN, Patched.CLOSING, Patched.CLOSED]).toEqual([0, 1, 2, 3]);
    const server = listen((req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => socket.close();
      return response;
    });
    try {
      class Sub extends Patched {}
      const a = new Patched(`ws://127.0.0.1:${server.addr.port}/`, { headers: { "x-a": "1" } } as never);
      const b = new Sub(`ws://127.0.0.1:${server.addr.port}/`);
      expect(a instanceof native && a instanceof Patched).toBe(true);
      expect(b instanceof Sub && b instanceof native).toBe(true);
      await Promise.all([closeOf(a), closeOf(b)]);
    } finally {
      await server.shutdown();
    }
  });

  test("a WebSocket ended by Bun's terminate() closes as in Bun, without an error", async () => {
    installDenoGlobal({ force: true });
    const server = listen((req) => Deno.upgradeWebSocket(req).response);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
      let errors = 0;
      ws.onerror = () => errors++;
      ws.onopen = () => ws.terminate();
      expect(await closeOf(ws)).toEqual([1006, false]);
      expect(errors).toBe(0);
    } finally {
      await server.shutdown();
    }
  });

  test("environment proxy resolution for WebSocket URLs", () => {
    const saved = { ...process.env };
    try {
      for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
        delete process.env[k];
      }
      expect(environmentProxy(new URL("ws://a.example/"))).toBeUndefined();
      process.env.HTTP_PROXY = "http://proxy:1";
      process.env.HTTPS_PROXY = "http://secure-proxy:2";
      expect(environmentProxy(new URL("ws://a.example/"))).toBe("http://proxy:1");
      expect(environmentProxy(new URL("wss://a.example/"))).toBe("http://secure-proxy:2");
      process.env.NO_PROXY = "localhost, .internal, exact.example";
      expect(environmentProxy(new URL("ws://localhost:1/"))).toBeUndefined();
      expect(environmentProxy(new URL("ws://svc.internal/"))).toBeUndefined();
      expect(environmentProxy(new URL("ws://sub.exact.example/"))).toBeUndefined();
      expect(environmentProxy(new URL("ws://other.example/"))).toBe("http://proxy:1");
      process.env.NO_PROXY = "*";
      expect(environmentProxy(new URL("ws://other.example/"))).toBeUndefined();
      // An empty variable counts as unset (measured on Deno): the lower-case
      // one and ALL_PROXY still apply.
      process.env.NO_PROXY = "";
      process.env.HTTP_PROXY = "";
      process.env.HTTPS_PROXY = "";
      process.env.ALL_PROXY = "http://all-proxy:3";
      expect(environmentProxy(new URL("ws://other.example/"))).toBe("http://all-proxy:3");
      expect(environmentProxy(new URL("wss://other.example/"))).toBe("http://all-proxy:3");
      process.env.http_proxy = "http://lower-proxy:4";
      expect(environmentProxy(new URL("ws://other.example/"))).toBe("http://lower-proxy:4");
      process.env.no_proxy = "other.example";
      expect(environmentProxy(new URL("ws://other.example/"))).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("network error mapping", () => {
  const bunError = (code: string, message = code) => Object.assign(new TypeError(message), { code, path: "", errno: 0 });
  const causeOf = (code: string, url = "https://h.test/x") =>
    ((fetchError(bunError(code), url, undefined) as Error).cause as Error).message.replace(`error sending request for url (${url}): `, "");

  test("codes that are hard to trigger", () => {
    for (const code of ["ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EINVAL"]) {
      expect(causeOf(code)).toBe(`client error (Connect): tcp connect error: ${formatOsErrorMessage(code)}`);
    }
    if (process.platform !== "win32") expect(causeOf("EAI_AGAIN")).toEndWith("dns error: failed to lookup address information: Temporary failure in name resolution");
    for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"]) {
      expect(causeOf(code)).toBe("client error (Connect): invalid peer certificate: UnknownIssuer");
    }
    expect(causeOf("CERT_HAS_EXPIRED")).toBe("client error (Connect): invalid peer certificate: certificate expired");
    expect(causeOf("ERR_TLS_CERT_ALTNAME_INVALID")).toBe(
      'client error (Connect): invalid peer certificate: certificate not valid for name "h.test"',
    );
    // Reached by a redirect, so the certificate is not one for the URL's host.
    expect(causeOf("ERR_TLS_CERT_ALTNAME_INVALID", "http://h.test/x")).toBe("client error (Connect): invalid peer certificate: NotValidForName");
    // Bun fetches `s3:` URLs, so a failure is not about the scheme.
    expect(causeOf("ECONNREFUSED", "s3://b/k")).toStartWith("client error (Connect): tcp connect error: ");
    expect(causeOf("SOMETHING_NEW")).toBe("client error (Connect): SOMETHING_NEW");
  });

  test("errors that are not network errors are returned unchanged", () => {
    const own = Object.assign(new TypeError("mine"), { code: "ECONNREFUSED" });
    // As `fs.createReadStream()` fails when it is the request body.
    const bodyError = Object.assign(new Error("ENOENT: no such file or directory, open '/nope'"), { code: "ENOENT", errno: -2, path: "/nope" });
    for (const err of [own, bodyError, new Error("boom"), new DOMException("x", "AbortError"), "text", undefined]) {
      expect(fetchError(err, "http://h.test/", undefined)).toBe(err);
    }
  });

  test("argument errors pass through fetch, and uninstalling restores Bun's errors", async () => {
    const native = fetch;
    installDenoGlobal();
    const err = await fetch("http://127.0.0.1:1/", { body: "x" }).catch((e) => e);
    expect(err.code).toBe("ERR_INVALID_ARG_VALUE");
    uninstallDenoGlobal();
    expect(fetch).toBe(native);
  });

  test("a remote module that cannot be fetched names the reason", async () => {
    installDenoGlobal();
    const cache = new RemoteModuleCache({ dir: "/nope/buno-remote" });
    await expect(Promise.resolve(cache.load("http://127.0.0.1:1/x.ts"))).rejects.toThrow("tcp connect error");
  });

  test("a WebSocket reason Bun words itself is kept", () => {
    const url = "ws://h.test/";
    const { message, error } = webSocketError(`WebSocket connection to '${url}' failed: Missing client protocol`, new Error("x"), url);
    expect(message).toBe("NetworkError: failed to connect to WebSocket: Missing client protocol");
    expect(error).toBeInstanceOf(DOMException);
  });
});
