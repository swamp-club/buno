// Deno.createHttpClient / Deno.HttpClient and fetch(input, { client }):
// validation, lifecycle, custom CA, direct TCP, Unix sockets, HTTP proxies.

import { assert, assertEquals, assertRejects, assertStrictEquals, errorShape } from "./_assert.ts";
import { runScript } from "./_child.ts";
import { caCert, serverCert, serverKey } from "./_tls.ts";

const unix = Deno.build.os !== "windows";

function listen(handler: Deno.ServeHandler, options: Record<string, unknown> = {}): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {}, ...options }, handler) as Deno.HttpServer<Deno.NetAddr>;
}

Deno.test("createHttpClient validation", () => {
  assertEquals(errorShape(() => Deno.createHttpClient({ cert: serverCert } as Deno.CreateHttpClientOptions)), [
    "TypeError",
    "If `cert` is specified, `key` must be specified as well for `Deno.createHttpClient`",
  ]);
  assertEquals(errorShape(() => Deno.createHttpClient({ cert: "x", key: "y" })), [
    "InvalidData",
    "No certificates found in certificate data",
  ]);
  assertEquals(errorShape(() => Deno.createHttpClient({ proxy: { url: "not a url" } })), [
    "URIError",
    "relative URL without a base",
  ]);
  assertEquals(errorShape(() => Deno.createHttpClient({ proxy: { url: "ftp://x" } })), ["TypeError", "invalid proxy url"]);
  assertEquals(
    errorShape(() => Deno.createHttpClient({ proxy: { transport: "nope" } } as unknown as Deno.CreateHttpClientOptions)),
    ["TypeError", `Invalid value for 'proxy.transport' option: "nope"`],
  );
  if (!unix) {
    assertEquals(
      errorShape(() => Deno.createHttpClient({ proxy: { transport: "unix", path: "/tmp/x.sock" } } as Deno.CreateHttpClientOptions)),
      ["TypeError", "Unix proxy is not supported on Windows"],
    );
  }
  // Accepted at creation.
  for (
    const options of [
      {},
      { caCerts: [caCert] },
      { http1: true, http2: false, poolIdleTimeout: 1000, poolMaxIdlePerHost: 2 },
      { proxy: { url: "http://127.0.0.1:1", basicAuth: { username: "u", password: "p" } } },
      ...(unix ? [{ proxy: { transport: "unix", path: "/tmp/x.sock" } }] : []),
      { proxy: { transport: "tcp", hostname: "127.0.0.1", port: 1 } },
    ] as Deno.CreateHttpClientOptions[]
  ) {
    const c = Deno.createHttpClient(options);
    assert(c instanceof Deno.HttpClient);
    c.close();
  }
});

Deno.test("HttpClient lifecycle: close, dispose, closed client", async () => {
  const server = listen(() => new Response("ok"));
  try {
    const c = Deno.createHttpClient({});
    const r = await fetch(`http://127.0.0.1:${server.addr.port}/`, { client: c });
    assertStrictEquals(await r.text(), "ok");
    assertStrictEquals(c.close(), undefined);
    assertEquals(errorShape(() => c.close()), ["BadResource", "Bad resource ID"]);
    c[Symbol.dispose]();
    await assertRejects(() => fetch(`http://127.0.0.1:${server.addr.port}/`, { client: c }), Deno.errors.BadResource, "Bad resource ID");
    {
      using d = Deno.createHttpClient({});
      assertStrictEquals(await (await fetch(`http://127.0.0.1:${server.addr.port}/`, { client: d })).text(), "ok");
    }
    assert(new Deno.HttpClient() instanceof Deno.HttpClient);
  } finally {
    await server.shutdown();
  }
});

Deno.test("fetch without a client is plain fetch", async () => {
  const server = listen((req) => new Response(req.headers.get("host")));
  try {
    const r = await fetch(`http://127.0.0.1:${server.addr.port}/`, { client: undefined } as RequestInit);
    assertStrictEquals(await r.text(), `127.0.0.1:${server.addr.port}`);
  } finally {
    await server.shutdown();
  }
});

Deno.test("a string body has a content type, unless the caller names one", async () => {
  const server = listen(async (req) => Response.json([req.headers.get("content-type"), await req.text()]));
  const url = `http://127.0.0.1:${server.addr.port}/`;
  using client = Deno.createHttpClient({});
  const text = "text/plain;charset=UTF-8";
  try {
    for (const [body, type] of [["b", text], ["", text], [new Uint8Array([98]), null], [new URLSearchParams("b"), "application/x-www-form-urlencoded;charset=UTF-8"]] as const) {
      const init = { method: "POST", body };
      assertStrictEquals(new Request(url, init).headers.get("content-type"), type);
      for (const sent of [fetch(url, init), fetch(url, { ...init, client }), fetch(new Request(url, init)), fetch(url, new Request(url, init))]) {
        assertEquals(((await (await sent).json()) as unknown[])[0], type);
      }
    }
    const own = { method: "POST", body: "b", headers: { "Content-Type": "a/b" } };
    assertEquals(await (await fetch(url, own)).json(), ["a/b", "b"]);
    assertEquals(await (await fetch(new Request(url, own), { headers: { "x-other": "1" } })).json(), [null, "b"]);
    // Headers that can be read only once.
    const once = { method: "POST", body: "b", headers: new Headers({ "content-type": "a/b" }).entries() as unknown as HeadersInit };
    assertEquals(await (await fetch(url, once)).json(), ["a/b", "b"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("fetch with a client reads options that are inherited or accessors", async () => {
  const server = listen(async (req) => Response.json([req.method, req.headers.get("x-a"), await req.text()]));
  const url = `http://127.0.0.1:${server.addr.port}/`;
  try {
    for (const proxy of [undefined, { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } as const]) {
      using client = Deno.createHttpClient({ proxy });
      class Init {
        client = client;
        get method() {
          return "POST";
        }
        get headers() {
          return { "x-a": "1" };
        }
        get body() {
          return "b";
        }
      }
      const inherited = Object.assign(Object.create({ method: "POST", headers: { "x-a": "1" }, body: "b" }), { client });
      for (const init of [new Init(), inherited]) assertEquals(await (await fetch(url, init)).json(), ["POST", "1", "b"]);
      const aborted = Object.assign(Object.create({ signal: AbortSignal.abort(new RangeError("mine")) }), { client });
      await assertRejects(() => fetch(url, aborted), RangeError, "mine");
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("createHttpClient checks the certificates it is given", async () => {
  const shape = (options: Deno.CreateHttpClientOptions) => {
    try {
      Deno.createHttpClient(options).close();
      return "ok";
    } catch (e) {
      return [(e as Error).name, (e as Error).message];
    }
  };
  const cut = 'Unable to add pem file to certificate store: section end "CERTIFICATE" missing';
  assertEquals(shape({ caCerts: [caCert + caCert.slice(0, 200)] }), ["TypeError", cut]);
  assertEquals(shape({ caCerts: ["-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"] }), ["TypeError", "invalid peer certificate: BadEncoding"]);
  assertEquals(shape({ cert: serverCert, key: "x" } as Deno.CreateHttpClientOptions), ["InvalidData", "No keys found in key data"]);
  assertEquals(shape({ cert: serverCert, key: serverKey } as Deno.CreateHttpClientOptions), "ok");
  // Text without a certificate adds none, and spoils nothing.
  const server = listen(() => new Response("secure"), { cert: serverCert, key: serverKey });
  try {
    for (const caCerts of [["", caCert], ["no certificate", caCert], [serverCert + caCert]]) {
      using client = Deno.createHttpClient({ caCerts });
      assertStrictEquals(await (await fetch(`https://localhost:${server.addr.port}/`, { client })).text(), "secure");
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("caCerts: a private CA verifies, without it the request fails", async () => {
  const server = listen(() => new Response("secure"), { cert: serverCert, key: serverKey });
  const client = Deno.createHttpClient({ caCerts: [caCert], http1: true, http2: false, poolIdleTimeout: 5000 });
  try {
    const r = await fetch(`https://localhost:${server.addr.port}/`, { client });
    assertStrictEquals(await r.text(), "secure");
    await assertRejects(() => fetch(`https://localhost:${server.addr.port}/`));
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("direct TCP: Host and url keep the original authority", async () => {
  const server = listen(async (req) =>
    Response.json({ host: req.headers.get("host"), url: req.url, method: req.method, body: await req.text() })
  );
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    let r = await fetch("http://swamp.invalid:4242/a?b=1", { client });
    assertEquals(await r.json(), { host: "swamp.invalid:4242", url: "http://swamp.invalid:4242/a?b=1", method: "GET", body: "" });
    assertStrictEquals(r.url, "http://swamp.invalid:4242/a?b=1");
    assertStrictEquals(r.redirected, false);
    r = await fetch(new Request("http://swamp.invalid/r", { method: "POST", body: "payload" }), { client });
    assertEquals(await r.json(), { host: "swamp.invalid", url: "http://swamp.invalid/r", method: "POST", body: "payload" });
    assertStrictEquals(r.url, "http://swamp.invalid/r");
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("poolMaxIdlePerHost: 0 (no pooling) and a very large count still fetch", async () => {
  const server = listen(() => new Response("ok"));
  try {
    for (const poolMaxIdlePerHost of [0, 1, 1e9]) {
      using client = Deno.createHttpClient({ poolMaxIdlePerHost });
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`http://127.0.0.1:${server.addr.port}/`, { client });
        assertStrictEquals(await r.text(), "ok", `poolMaxIdlePerHost ${poolMaxIdlePerHost}`);
      }
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("direct TCP: URL credentials become Basic auth; a string body has its content-type", async () => {
  const server = listen(async (req) => {
    if (new URL(req.url).pathname === "/away") return Response.redirect("http://other.invalid/z", 302);
    // The path, not `req.url`: Bun.serve rebuilds an absolute-form `https:` target as `http:`.
    const u = new URL(req.url);
    return Response.json({
      url: `${u.host}${u.pathname}`,
      auth: req.headers.get("authorization"),
      type: req.headers.get("content-type")?.toLowerCase() ?? null,
      body: await req.text(),
    });
  });
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    let r = await fetch("http://user:p%40w@swamp.invalid/z", { client });
    assertStrictEquals(r.url, "http://user:p%40w@swamp.invalid/z");
    assertEquals(await r.json(), { url: "swamp.invalid/z", auth: "Basic dXNlcjpwQHc=", type: null, body: "" });
    r = await fetch("https://user:pw@swamp.invalid/z", { client, method: "POST", body: "text" });
    assertEquals(await r.json(), {
      url: "swamp.invalid/z",
      auth: "Basic dXNlcjpwdw==",
      type: "text/plain;charset=utf-8",
      body: "text",
    });
    // Credentials are not carried to another origin.
    r = await fetch("http://user:pw@swamp.invalid/away", { client });
    assertEquals(await r.json(), { url: "other.invalid/z", auth: null, type: null, body: "" });
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("direct TCP: a FormData body arrives with a matching boundary, also after a 307", async () => {
  const server = listen(async (req) => {
    if (new URL(req.url).pathname === "/redirect") {
      return new Response(null, { status: 307, headers: { location: "/form" } });
    }
    const form = await req.formData();
    return new Response(`${form.get("a")} ${form.get("b")}`);
  });
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    for (const path of ["/form", "/redirect"]) {
      const body = new FormData();
      body.append("a", "1");
      body.append("b", "two");
      const r = await fetch(`http://form.invalid${path}`, { client, method: "POST", body });
      assertStrictEquals(await r.text(), "1 two");
    }
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("direct TCP: streaming request and response bodies", async () => {
  const server = listen((req) => new Response(req.body));
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("one,"));
        c.enqueue(enc.encode("two"));
        c.close();
      },
    });
    const r = await fetch("http://stream.invalid/echo", { client, method: "POST", body, duplex: "half" } as RequestInit);
    assertStrictEquals(await r.text(), "one,two");
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("direct TCP: redirects are followed through the endpoint", async () => {
  const server = listen((req) => {
    const u = new URL(req.url);
    if (u.pathname === "/abs") return Response.redirect("http://swamp.invalid:4242/rel", 302);
    if (u.pathname === "/rel") return new Response(null, { status: 307, headers: { location: "/final?x" } });
    return new Response(`${req.method} ${req.headers.get("host")} ${req.url}`);
  });
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    const r = await fetch("http://swamp.invalid:4242/abs", { client });
    assertStrictEquals(await r.text(), "GET swamp.invalid:4242 http://swamp.invalid:4242/final?x");
    assertStrictEquals(r.url, "http://swamp.invalid:4242/final?x");
    assertStrictEquals(r.redirected, true);
    const m = await fetch("http://swamp.invalid:4242/abs", { client, redirect: "manual" });
    assertStrictEquals(m.status, 302);
    assertStrictEquals(m.headers.get("location"), "http://swamp.invalid:4242/rel");
    await m.body?.cancel();
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("direct TCP ignores HTTP_PROXY; plain fetch honors it", async () => {
  const server = listen(() => new Response("reached"));
  try {
    const out = await runScript(
      `
      const port = ${server.addr.port};
      const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port } });
      const direct = await (await fetch("http://swamp.invalid/x", { client })).text();
      client.close();
      let plain;
      try {
        await fetch("http://swamp.invalid/x");
        plain = "reached";
      } catch {
        plain = "failed";
      }
      console.log(JSON.stringify([direct, plain]));
      `,
      { HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1", NO_PROXY: "", no_proxy: "" },
    );
    assertStrictEquals(out.code, 0, out.stderr);
    assertEquals(JSON.parse(out.stdout), ["reached", "failed"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test({ name: "Unix proxy: requests go over the socket with the URL's authority", ignore: !unix }, async () => {
  const dir = await Deno.makeTempDir({ prefix: "buno_client_" });
  const path = `${dir}/s.sock`;
  const server = Deno.serve({ path, onListen() {} }, (req) => new Response(`${req.headers.get("host")} ${req.url}`));
  const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
  try {
    const r = await fetch("http://foo.bar:99/x?y", { client });
    assertStrictEquals(await r.text(), "foo.bar:99 http://foo.bar:99/x?y");
    assertStrictEquals(r.url, "http://foo.bar:99/x?y");
  } finally {
    client.close();
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({ name: "Unix proxy: an https: URL goes over the socket without TLS", ignore: !unix }, async () => {
  const dir = await Deno.makeTempDir({ prefix: "buno_client_" });
  const path = `${dir}/s.sock`;
  const listener = Deno.listen({ transport: "unix", path });
  const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
  try {
    const served = (async () => {
      using conn = await listener.accept();
      const buf = new Uint8Array(4096);
      const text = new TextDecoder().decode(buf.subarray(0, (await conn.read(buf)) ?? 0));
      await conn.write(new TextEncoder().encode("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
      return [text.split("\r\n")[0], /\r\nhost: (.*)\r\n/i.exec(text)?.[1]];
    })();
    const r = await fetch("https://foo.bar/x?y", { client });
    assertEquals([await r.text(), r.url], ["ok", "https://foo.bar/x?y"]);
    assertEquals(await served, ["GET https://foo.bar/x?y HTTP/1.1", "foo.bar"]);
  } finally {
    client.close();
    listener.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("HTTP proxy with basicAuth sends Proxy-Authorization", async () => {
  const seen: unknown[] = [];
  const proxy = listen((req) => {
    seen.push([req.headers.get("proxy-authorization"), req.headers.get("host")]);
    return new Response("via proxy");
  });
  const client = Deno.createHttpClient({
    proxy: { url: `http://127.0.0.1:${proxy.addr.port}`, basicAuth: { username: "user", password: "pass" } },
  });
  try {
    const r = await fetch("http://upstream.invalid/thing", { client });
    assertStrictEquals(await r.text(), "via proxy");
    assertEquals(seen, [[`Basic ${btoa("user:pass")}`, "upstream.invalid"]]);
  } finally {
    client.close();
    await proxy.shutdown();
  }
});
