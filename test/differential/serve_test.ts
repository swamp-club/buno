// Deno.serve / Deno.HttpServer: overloads, addresses, handler info, errors,
// default messages, shutdown, Unix sockets, TLS, and the Bun defaults buno
// overrides (idle timeout, body size).

import { assert, assertEquals, assertRejects, assertStrictEquals, errorShape } from "./_assert.ts";
import { isBun } from "./_child.ts";
import { caCert, serverCert, serverKey } from "./_http_tls.ts";

const unix = Deno.build.os !== "windows";

/**
 * Runs a script in a fresh process and returns its output. Unlike
 * `runScript`, Deno runs without `--quiet`, which hides serve's listen message.
 */
async function runLoud(source: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = await Deno.makeTempDir({ prefix: "buno_serve_" });
  const file = `${dir}/script.ts`;
  try {
    await Deno.writeTextFile(file, source);
    const polyfill = new URL("../../src/polyfill.ts", import.meta.url);
    const polyfillPath = Deno.build.os === "windows"
      ? decodeURIComponent(polyfill.pathname).replace(/^\/([A-Za-z]:)/, "$1")
      : decodeURIComponent(polyfill.pathname);
    const args = isBun ? ["--preload", polyfillPath, file] : ["run", "-A", file];
    const out = await new Deno.Command(Deno.execPath(), { args, env: { NO_COLOR: "1" } }).output();
    const dec = new TextDecoder();
    return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function port(server: Deno.HttpServer): number {
  return (server.addr as Deno.NetAddr).port;
}

function listen(handler: Deno.ServeHandler, options: Partial<Deno.ServeTcpOptions> = {}): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {}, ...options }, handler) as Deno.HttpServer<Deno.NetAddr>;
}

const protoName = (o: object) => {
  const p = Object.getPrototypeOf(o);
  return p === null ? null : p === Object.prototype ? "Object" : p.constructor?.name;
};

Deno.test("serve argument validation", () => {
  const serve = Deno.serve as (...args: unknown[]) => unknown;
  assertEquals(errorShape(() => serve()), [
    "TypeError",
    "Cannot serve HTTP requests: either a `handler` or `options` must be specified",
  ]);
  assertEquals(errorShape(() => serve({ port: 0 })), [
    "TypeError",
    "Cannot serve HTTP requests: handler must be a function, received undefined",
  ]);
  assertEquals(errorShape(() => serve({ port: 0, handler: 1 })), [
    "TypeError",
    "Cannot serve HTTP requests: handler must be a function, received number",
  ]);
  const h = () => new Response();
  assertEquals(errorShape(() => serve({ port: 0, cert: "x" }, h)), [
    "TypeError",
    "Both 'cert' and 'key' must be provided to enable HTTPS",
  ]);
  assertEquals(errorShape(() => serve({ port: 0, certFile: "x" }, h)), [
    "TypeError",
    "Unsupported 'certFile' / 'keyFile' options provided: use 'cert' / 'key' instead.",
  ]);
  assertEquals(errorShape(() => serve({ port: 0, alpnProtocols: ["h2"] }, h)), [
    "TypeError",
    "Unsupported 'alpnProtocols' option provided. 'h2' and 'http/1.1' are automatically supported.",
  ]);
});

Deno.test("serve overloads all reach the handler", async () => {
  const handler = (req: Request) => new Response(new URL(req.url).pathname);
  const a = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {}, handler });
  const b = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, handler);
  try {
    for (const s of [a, b]) {
      const r = await fetch(`http://127.0.0.1:${port(s)}/ok`);
      assertStrictEquals(await r.text(), "/ok");
    }
  } finally {
    await a.shutdown();
    await b.shutdown();
  }
});

Deno.test("server object, addr and onListen", async () => {
  const order: string[] = [];
  let listened: unknown;
  const server = Deno.serve({
    port: 0,
    hostname: "127.0.0.1",
    onListen(addr) {
      order.push("onListen");
      listened = addr;
    },
  }, () => new Response("x"));
  order.push("returned");
  try {
    assertEquals(order, ["onListen", "returned"]);
    assertStrictEquals(listened, server.addr, "onListen receives server.addr itself");
    assertEquals(Object.keys(server.addr), ["hostname", "port", "transport"]);
    assertStrictEquals(protoName(server.addr), null);
    assertStrictEquals(server.addr.transport, "tcp");
    assertStrictEquals((server.addr as Deno.NetAddr).hostname, "127.0.0.1");
    assert(port(server) > 0);
    assertEquals(Object.getOwnPropertyNames(server), ["addr", "finished", "shutdown", "ref", "unref"]);
    assertEquals(Object.getOwnPropertySymbols(server), [Symbol.asyncDispose]);
    assertStrictEquals(protoName(server), "Object");
  } finally {
    await server.shutdown();
  }
});

Deno.test("handler info: ServeHandlerInfo with remoteAddr and completed", async () => {
  let seen: { proto: unknown; own: string[]; getters: string[]; remote: Deno.NetAddr } | undefined;
  let completed: Promise<void> | undefined;
  const server = listen((_req, info) => {
    const proto = Object.getPrototypeOf(info);
    seen = {
      proto: proto.constructor.name,
      own: Object.getOwnPropertyNames(info),
      getters: Object.getOwnPropertyNames(proto).filter((k) => typeof Object.getOwnPropertyDescriptor(proto, k)!.get === "function"),
      remote: info.remoteAddr as Deno.NetAddr,
    };
    completed = info.completed;
    return new Response("hi");
  });
  try {
    const r = await fetch(`http://127.0.0.1:${port(server)}/`);
    assertStrictEquals(await r.text(), "hi");
    assertStrictEquals(await completed, undefined);
    assertEquals(seen!.proto, "ServeHandlerInfo");
    assertEquals(seen!.own, []);
    assertEquals(seen!.getters.sort(), ["completed", "remoteAddr"]);
    assertStrictEquals(seen!.remote.transport, "tcp");
    assertStrictEquals(seen!.remote.hostname, "127.0.0.1");
    assert(seen!.remote.port > 0);
  } finally {
    await server.shutdown();
  }
});

Deno.test("remoteAddr after the response throws 'Request closed'", async () => {
  let info: Deno.ServeHandlerInfo | undefined;
  const server = listen((_req, i) => {
    info = i;
    return new Response("hi");
  });
  try {
    await (await fetch(`http://127.0.0.1:${port(server)}/`)).text();
    await new Promise((r) => setTimeout(r, 50));
    assertEquals(errorShape(() => info!.remoteAddr), ["TypeError", "Request closed"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("default onError: bare 500 with only content-length", async () => {
  const server = listen((req) => {
    if (req.url.endsWith("/throw")) throw new Error("boom");
    if (req.url.endsWith("/reject")) return Promise.reject(new Error("boom"));
    return "not a response" as unknown as Response;
  });
  try {
    for (const path of ["/throw", "/reject", "/bad"]) {
      const r = await fetch(`http://127.0.0.1:${port(server)}${path}`);
      assertStrictEquals(r.status, 500, path);
      assertStrictEquals(await r.text(), "Internal Server Error", path);
      assertStrictEquals(r.headers.get("content-length"), "21", path);
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("custom onError, and an onError that throws", async () => {
  const a = listen(() => {
    throw new Error("x");
  }, { onError: (e) => new Response(`custom ${(e as Error).message}`, { status: 418 }) });
  const b = listen(() => {
    throw new Error("x");
  }, {
    onError: () => {
      throw new Error("onError throws");
    },
  });
  try {
    let r = await fetch(`http://127.0.0.1:${port(a)}/`);
    assertEquals([r.status, await r.text()], [418, "custom x"]);
    r = await fetch(`http://127.0.0.1:${port(b)}/`);
    assertEquals([r.status, await r.text()], [500, "Internal Server Error"]);
  } finally {
    await a.shutdown();
    await b.shutdown();
  }
});

Deno.test("default listen message on stderr", async () => {
  const out = await runLoud(`
    const a = Deno.serve({ port: 0, hostname: "127.0.0.1" }, () => new Response());
    const b = Deno.serve({ port: 0 }, () => new Response());
    console.log(JSON.stringify([a.addr.port, b.addr.port]));
    await a.shutdown();
    await b.shutdown();
  `);
  assertStrictEquals(out.code, 0, out.stderr);
  const [pa, pb] = JSON.parse(out.stdout) as number[];
  assertEquals(out.stderr.trim().split("\n"), [
    `Listening on http://127.0.0.1:${pa}/`,
    `Listening on http://0.0.0.0:${pb}/ (http://localhost:${pb}/)`,
  ]);
});

Deno.test("shutdown drains in-flight requests; finished and repeated shutdown resolve", async () => {
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const server = listen(async () => {
    start();
    await new Promise((r) => setTimeout(r, 300));
    return new Response("slow");
  });
  const p = port(server);
  const pending = fetch(`http://127.0.0.1:${p}/`).then((r) => r.text());
  await started;
  const shutdown = server.shutdown();
  assertStrictEquals(await pending, "slow");
  assertStrictEquals(await shutdown, undefined);
  assertStrictEquals(await server.finished, undefined);
  assertStrictEquals(await server.shutdown(), undefined);
  // The port is free again.
  const again = listen(() => new Response("again"), { port: p });
  assertStrictEquals(await (await fetch(`http://127.0.0.1:${p}/`)).text(), "again");
  await again.shutdown();
});

Deno.test("signal aborts the server; asyncDispose shuts down", async () => {
  const ac = new AbortController();
  const server = listen(() => new Response(), { signal: ac.signal });
  ac.abort();
  assertStrictEquals(await server.finished, undefined);
  let finished: Promise<void>;
  {
    await using s = listen(() => new Response("d"));
    finished = s.finished;
    assertStrictEquals(await (await fetch(`http://127.0.0.1:${port(s)}/`)).text(), "d");
  }
  assertStrictEquals(await finished, undefined);
});

Deno.test("address in use is AddrInUse", async () => {
  const a = listen(() => new Response());
  try {
    const [name] = errorShape(() => listen(() => new Response(), { port: port(a) }));
    assertStrictEquals(name, "AddrInUse");
  } finally {
    await a.shutdown();
  }
});

Deno.test("request url, method, headers and body round trip", async () => {
  const server = listen(async (req) => {
    return Response.json({
      url: req.url,
      method: req.method,
      header: req.headers.get("x-test"),
      body: await req.text(),
    });
  });
  try {
    const r = await fetch(`http://127.0.0.1:${port(server)}/p?q=1`, {
      method: "PUT",
      headers: { "x-test": "yes" },
      body: "payload",
    });
    assertEquals(await r.json(), {
      url: `http://127.0.0.1:${port(server)}/p?q=1`,
      method: "PUT",
      header: "yes",
      body: "payload",
    });
  } finally {
    await server.shutdown();
  }
});

Deno.test({ name: "Unix socket: addr, remoteAddr and request url", ignore: !unix }, async () => {
  const dir = await Deno.makeTempDir({ prefix: "buno_serve_" });
  const path = `${dir}/s.sock`;
  let seen: unknown;
  let listened: unknown;
  const server = Deno.serve({ path, onListen: (a) => void (listened = a) }, (req, info) => {
    seen = { url: req.url, remote: info.remoteAddr };
    return new Response("unix");
  });
  const client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
  try {
    assertEquals(server.addr, { transport: "unix", path });
    assertStrictEquals(listened, server.addr);
    const r = await fetch("http://localhost/p?q", { client });
    assertStrictEquals(await r.text(), "unix");
    assertEquals(seen, { url: "http://localhost/p?q", remote: { transport: "unix", path } });
  } finally {
    client.close();
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Unix socket default listen message", { ignore: !unix }, async () => {
  const out = await runLoud(`
    const dir = Deno.makeTempDirSync();
    const s = Deno.serve({ path: dir + "/s.sock" }, () => new Response());
    console.log(dir + "/s.sock");
    await s.shutdown();
    Deno.removeSync(dir, { recursive: true });
  `);
  assertStrictEquals(out.code, 0, out.stderr);
  assertStrictEquals(out.stderr.trim(), `Listening on ${out.stdout.trim()}`);
});

Deno.test("TLS: https with a custom-CA client; default listen message", async () => {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", cert: serverCert, key: serverKey, onListen() {} }, (req) => new Response(`tls ${new URL(req.url).protocol}`));
  const client = Deno.createHttpClient({ caCerts: [caCert] });
  try {
    const r = await fetch(`https://localhost:${port(server)}/`, { client });
    assertStrictEquals(await r.text(), "tls https:");
    await assertRejects(() => fetch(`https://localhost:${port(server)}/`));
  } finally {
    client.close();
    await server.shutdown();
  }
  const out = await runLoud(`
    const s = Deno.serve({ port: 0, hostname: "127.0.0.1", cert: ${JSON.stringify(serverCert)}, key: ${JSON.stringify(serverKey)} }, () => new Response());
    console.log(s.addr.port);
    await s.shutdown();
  `);
  assertStrictEquals(out.code, 0, out.stderr);
  assertStrictEquals(out.stderr.trim(), `Listening on https://127.0.0.1:${out.stdout.trim()}/`);
});

Deno.test("a streaming response survives a pause past Bun's 10 s idle timeout", async () => {
  const server = listen(() =>
    new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("a"));
          await new Promise((r) => setTimeout(r, 11_500));
          controller.enqueue(new TextEncoder().encode("b"));
          controller.close();
        },
      }),
    )
  );
  try {
    const r = await fetch(`http://127.0.0.1:${port(server)}/`);
    assertStrictEquals(await r.text(), "ab");
  } finally {
    await server.shutdown();
  }
});

Deno.test("a request body over Bun's 128 MB default is accepted", async () => {
  const server = listen(async (req) => new Response(String((await req.arrayBuffer()).byteLength)));
  try {
    const size = 129 * 1024 * 1024;
    const r = await fetch(`http://127.0.0.1:${port(server)}/`, { method: "POST", body: new Uint8Array(size) });
    assertStrictEquals(r.status, 200);
    assertStrictEquals(await r.text(), String(size));
  } finally {
    await server.shutdown();
  }
});
