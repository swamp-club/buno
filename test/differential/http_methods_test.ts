// Request methods other than the usual ones (`LIST`, as HashiCorp Vault uses):
// what Request keeps and refuses, what goes out on the wire, and the round
// trip to a Deno.serve server in the same process.

import { createServer } from "node:net";
import { gzipSync } from "node:zlib";
import { assertEquals, assertRejects, assertStrictEquals, errorShape } from "./_assert.ts";
import { runChild } from "./_child.ts";
import { caCert, serverCert, serverKey } from "./_tls.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const url = "http://127.0.0.1:9/";

const echo = async (req: Request) =>
  Response.json({
    method: req.method,
    url: new URL(req.url).pathname + new URL(req.url).search,
    body: await req.text(),
    x: req.headers.get("x-test"),
    extra: [...req.headers.keys()].filter((k) => k.startsWith("x-") && k !== "x-test"),
  });

async function withServer(handler: Deno.ServeHandler, fn: (base: string) => Promise<void>, hostname = "127.0.0.1") {
  const server = Deno.serve({ port: 0, hostname, onListen() {} }, handler);
  try {
    await fn(`http://${hostname === "0.0.0.0" ? "localhost" : hostname}:${(server.addr as Deno.NetAddr).port}`);
  } finally {
    await server.shutdown();
  }
}

/** Answers one connection with `reply`, closes it, and gives back what it was sent. */
async function answered<T>(reply: string | Uint8Array, use: (base: string) => Promise<T>) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const served = (async () => {
    const conn = await listener.accept();
    let text = "";
    const buf = new Uint8Array(4096);
    while (!text.includes("\r\n\r\n")) text += dec.decode(buf.subarray(0, (await conn.read(buf)) ?? 0));
    for (let left = typeof reply === "string" ? enc.encode(reply) : reply; left.length > 0;) left = left.subarray(await conn.write(left));
    conn.close();
    return text;
  })();
  const result = await use(`http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`);
  listener.close();
  return { text: await served, result };
}

/** Sends one request, and gives back what it looked like and how it was answered. */
async function captured(send: (base: string) => Promise<Response>, reply = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok") {
  const { text, result } = await answered(reply, async (base) => {
    const res = await send(base);
    return { res, body: await res.text() };
  });
  return { text, ...result };
}

Deno.test("Request keeps any method, and upper-cases only the usual ones", () => {
  const methods = ["LIST", "list", "FOO-bar", "PURGE", "patch", "Patch", "PATCH", "Get", "post", "Delete", "oPtIoNs", "head", "Put"];
  assertEquals(
    methods.map((method) => new Request(url, { method }).method),
    ["LIST", "list", "FOO-bar", "PURGE", "patch", "Patch", "PATCH", "GET", "POST", "DELETE", "OPTIONS", "HEAD", "PUT"],
  );
  assertStrictEquals(new Request(url).method, "GET");
  assertStrictEquals(new Request(url, { method: undefined }).method, "GET");
});

Deno.test("Request refuses invalid and forbidden methods, and so does fetch", async () => {
  for (const method of ["", "a b", "é", "a/b"]) {
    assertEquals(errorShape(() => new Request(url, { method })), ["TypeError", "Method is not valid"]);
    await assertRejects(() => fetch(url, { method }), TypeError, "Method is not valid");
  }
  for (const method of ["CONNECT", "trace", "TRACK"]) {
    assertEquals(errorShape(() => new Request(url, { method })), ["TypeError", "Method is forbidden"]);
    await assertRejects(() => fetch(url, { method }), TypeError, "Method is forbidden");
  }
});

Deno.test("a custom method survives clone() and new Request(request)", async () => {
  const req = new Request(url, { method: "LIST", body: "b", headers: { "x-test": "1" } });
  const copy = req.clone();
  assertEquals([copy.method, copy.clone().method, await copy.text()], ["LIST", "LIST", "b"]);
  const again = new Request(req, { headers: { "x-test": "2" } });
  assertEquals([again.method, again.headers.get("x-test"), await again.text()], ["LIST", "2", "b"]);
  const list = new Request(url, { method: "LIST" });
  assertStrictEquals(new Request(list, { method: "post" }).method, "POST");
  assertStrictEquals(new Request("http://127.0.0.1:9/other", list).method, "LIST");
  assertStrictEquals(list.body, null);
  assertEquals(Object.keys(list), []);
  class Sub extends Request {}
  const sub = new Sub(url, { method: "LIST" });
  assertEquals([sub.method, sub instanceof Sub], ["LIST", true]);
  // A subclass's own clone() runs, and what it gets from super.clone() keeps the method.
  class Counted extends Request {
    clones = 0;
    override clone(): Request {
      this.clones++;
      return super.clone();
    }
  }
  const counted = new Counted(url, { method: "LIST" });
  assertEquals([counted.clone().method, counted.clone().clone().method, counted.clones], ["LIST", "LIST", 2]);
});

Deno.test("LIST goes out as LIST, with the path, headers and body given", async () => {
  const plain = await captured((base) => fetch(`${base}/v1/secret?list=true#frag`, { method: "LIST", headers: { "x-vault-token": "t" } }));
  assertStrictEquals(plain.text.split("\r\n")[0], "LIST /v1/secret?list=true HTTP/1.1");
  assertEquals([/\r\nx-vault-token: t\r\n/i.test(plain.text), plain.body, plain.res.status], [true, "ok", 200]);
  assertStrictEquals(new URL(plain.res.url).pathname + new URL(plain.res.url).search + new URL(plain.res.url).hash, "/v1/secret?list=true");
  assertStrictEquals(plain.text.toLowerCase().includes("x-buno"), false);
  const request = await captured((base) => fetch(new Request(`${base}/r`, { method: "patch" })));
  assertStrictEquals(request.text.split("\r\n")[0], "patch /r HTTP/1.1");
});

Deno.test("the usual methods go out in upper case and with their body, however they are written", async () => {
  await withServer(echo, async (base) => {
    using client = Deno.createHttpClient({});
    for (const method of ["Post", "Delete", "pUt"]) {
      const init = { method, body: "b", headers: { "x-test": "1" } };
      for (const res of [await fetch(base, init), await fetch(new Request(base, init)), await fetch(base, { ...init, client })]) {
        assertEquals(await res.json(), { method: method.toUpperCase(), url: "/", body: "b", x: "1", extra: [] });
      }
    }
  });
});

Deno.test("a path that starts with two slashes, and an empty query, go out as they are", async () => {
  for (const method of ["GET", "LIST"]) {
    for (const path of ["//a/b?c", "//", "/a?", "/a//b"]) {
      assertStrictEquals((await captured((base) => fetch(base + path, { method }))).text.split("\r\n")[0], `${method} ${path} HTTP/1.1`);
    }
  }
});

Deno.test("a caller's Content-Length and Transfer-Encoding do not frame a LIST", async () => {
  // As when the headers are copied from another request.
  const framing = (text: string) => [Number(/\r\ncontent-length: (\d+)\r\n/i.exec(text)?.[1] ?? NaN), /\r\ntransfer-encoding:/i.test(text)];
  const empty = await captured((base) => fetch(base, { method: "LIST", headers: { "content-length": "5" } }));
  assertEquals([framing(empty.text), empty.body], [[NaN, false], "ok"]);
  const chunked = await captured((base) => fetch(base, { method: "LIST", headers: { "transfer-encoding": "chunked" } }));
  assertEquals([framing(chunked.text), chunked.body], [[NaN, false], "ok"]);
  const body = await captured((base) => fetch(base, { method: "LIST", headers: { "content-length": "50" }, body: "abc" }));
  assertEquals([framing(body.text), body.body], [[3, false], "ok"]);
  // Never both, which servers refuse. (Deno keeps the chunked encoding, buno the length.)
  const both = await captured((base) => fetch(base, { method: "LIST", headers: { "transfer-encoding": "chunked" }, body: "abc" }));
  assertStrictEquals(framing(both.text).filter((f) => f).length, 1);
});

Deno.test("a caller's Expect and Trailer leave the method and the framing alone", async () => {
  const length = (text: string) => /\r\ncontent-length: (\d+)\r\n/i.exec(text)?.[1];
  for (const body of [undefined, "hi"]) {
    const { text } = await captured((base) => fetch(base, { method: "List", headers: { expect: "100-continue" }, body }));
    assertEquals([text.split("\r\n")[0], length(text)], ["List / HTTP/1.1", body && "2"]);
    assertEquals([/\r\nexpect: 100-continue\r\n/i.test(text), /\r\ntransfer-encoding:/i.test(text)], [true, false]);
  }
  const trailer = await captured((base) => fetch(base, { method: "LIST", headers: { trailer: "x-sum" } }));
  assertEquals([trailer.text.split("\r\n")[0], trailer.body], ["LIST / HTTP/1.1", "ok"]);
});

Deno.test("a POST or PUT without a body says that it has none, the other methods do not", async () => {
  // The path takes these through the same client as a LIST.
  for (const [method, length] of [["POST", "0"], ["PUT", "0"], ["PATCH", undefined], ["DELETE", undefined], ["GET", undefined]] as const) {
    const { text } = await captured((base) => fetch(`${base}//a`, { method }));
    assertEquals([method, /\r\ncontent-length: (\d+)\r\n/i.exec(text)?.[1]], [method, length]);
  }
});

Deno.test("a null body in init leaves a Request its own", async () => {
  await withServer(echo, async (base) => {
    for (const method of ["POST", "LIST"]) {
      const request = () => new Request(base, { method, body: "b", headers: { "x-test": "1" } });
      for (const res of [await fetch(request(), { body: null }), await fetch(new Request(request(), { body: null }))]) {
        assertEquals(await res.json(), { method, url: "/", body: "b", x: "1", extra: [] });
      }
    }
  });
});

Deno.test("fetch(url, init) reads an init whose options are accessors: a Request, a class instance", async () => {
  class Init {
    get method() {
      return "LIST";
    }
    get headers() {
      return { "x-test": "1" };
    }
    get body() {
      return "b";
    }
  }
  class PrivateInit {
    #method = "LIST";
    #headers = { "x-test": "1" };
    get method() {
      return this.#method;
    }
    get headers() {
      return this.#headers;
    }
    get body() {
      return "b";
    }
  }
  const request = new Request(url, { method: "LIST", headers: { "x-test": "1" }, body: "b" });
  await withServer(echo, async (base) => {
    for (const init of [request, new Init() as RequestInit, new PrivateInit() as RequestInit]) {
      assertEquals(await (await fetch(`${base}/i`, init)).json(), { method: "LIST", url: "/i", body: "b", x: "1", extra: [] });
    }
  });
});

Deno.test("an empty LIST response that names a content-encoding", async () => {
  for (const encoding of ["gzip", "br"]) {
    const { res, body } = await captured((base) => fetch(base, { method: "LIST" }), `HTTP/1.1 200 OK\r\ncontent-encoding: ${encoding}\r\ncontent-length: 0\r\n\r\n`);
    assertEquals([res.status, body], [200, ""], encoding);
  }
});

Deno.test("a LIST response that breaks off, or is not what it says, fails with fetch's errors", async () => {
  const head = "HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\nconnection: close\r\n\r\n";
  const gzipped = (bytes: Uint8Array) => new Uint8Array([...enc.encode(head), ...bytes]);
  const whole = gzipSync("text".repeat(1000));
  for (const [reply, message] of [
    ["HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npart", "error reading a body from connection"],
    ["HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\npart", "error reading a body from connection"],
    [gzipped(enc.encode("not gzip at all")), "Invalid gzip header"],
    [gzipped(whole.subarray(0, whole.length - 12)), "unexpected end of file"],
  ] as const) {
    const { result } = await answered(reply, async (base) => {
      const res = await fetch(base, { method: "LIST" });
      return [res.status, await res.text().catch((e) => [e.constructor.name, e.message, "code" in e])];
    });
    assertEquals(result, [200, ["TypeError", message, false]]);
  }
});

Deno.test("a LIST response with large headers, and one with a status above 599", async () => {
  const large = await captured(
    (base) => fetch(base, { method: "LIST" }),
    `HTTP/1.1 200 OK\r\nx-large: ${"a".repeat(200_000)}\r\ncontent-length: 2\r\n\r\nok`,
  );
  assertEquals([large.body, large.res.headers.get("x-large")?.length], ["ok", 200_000]);
  const odd = await captured((base) => fetch(base, { method: "LIST" }), "HTTP/1.1 799 Odd\r\ncontent-length: 2\r\n\r\nok");
  assertEquals([odd.res.status, odd.res.ok, odd.body], [799, false, "ok"]);
});

Deno.test("a LIST response: clone() keeps url and redirected, blob() the type", async () => {
  await withServer(
    (req) => new URL(req.url).pathname === "/to" ? new Response("p", { headers: { "content-type": "image/png" } }) : Response.redirect(new URL("/to", req.url), 307),
    async (base) => {
      const res = await fetch(base, { method: "LIST" });
      const copy = res.clone();
      assertEquals([copy.url, copy.redirected, copy.clone().url], [`${base}/to`, true, `${base}/to`]);
      assertEquals([(await copy.blob()).type, (await res.blob()).type], ["image/png", "image/png"]);
    },
  );
});

/** Answers every request with `reply`, on connections that stay open until `close(number of the request)`. */
function rawServer(reply: string, close: (request: number) => boolean = () => false) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const conns: Deno.Conn[] = [];
  const done = (async () => {
    for await (const conn of listener) {
      conns.push(conn);
      void (async () => {
        const buf = new Uint8Array(4096);
        for (let n = 1; (await conn.read(buf)) !== null; n++) {
          if (close(n)) return conn.close();
          await conn.write(enc.encode(reply));
        }
      })().catch(() => {});
    }
  })();
  return {
    url: `http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/`,
    conns,
    async [Symbol.asyncDispose]() {
      listener.close();
      await done.catch(() => {});
      for (const conn of conns) {
        try {
          conn.close();
        } catch {
          // Closed already.
        }
      }
    },
  };
}

Deno.test("a LIST response nobody reads does not keep the process running", async () => {
  await using server = rawServer("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n");
  for (const read of ["", "await res.body.getReader().read();"]) {
    const script = `const res = await fetch(Deno.args[0], { method: "LIST" }); ${read} console.log(res.status);`;
    const { stdout, stderr, timedOut } = await runChild(script, { args: [server.url], timeoutMs: 5000 });
    assertEquals([stdout, stderr, timedOut], ["200\n", "", false]);
  }
});

Deno.test("aborting a LIST while its response is read gives the signal's reason", async () => {
  await using server = rawServer("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n");
  const controller = new AbortController();
  const res = await fetch(server.url, { method: "LIST", signal: controller.signal });
  const read = assertRejects(() => res.text(), RangeError, "mine");
  controller.abort(new RangeError("mine"));
  await read;
  const timed = await fetch(server.url, { method: "LIST", signal: AbortSignal.timeout(500) });
  assertStrictEquals((await timed.text().catch((e) => e)).name, "TimeoutError");
});

Deno.test("aborting a LIST whose request body never ends", async () => {
  await using server = rawServer("");
  const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(enc.encode("a")) });
  const controller = new AbortController();
  const sent = assertRejects(
    () => fetch(server.url, { method: "LIST", body, signal: controller.signal, duplex: "half" } as RequestInit),
    RangeError,
    "mine",
  );
  setTimeout(() => controller.abort(new RangeError("mine")), 50);
  await sent;
});

/** Collects what it is sent, and answers once with `reply` when that contains `after`. */
async function uploadServer(after: string, reply = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok") {
  const got = { text: "", connections: 0, url: "" };
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  const sockets = new Set<{ destroy(): void }>();
  const server = createServer((socket) => {
    sockets.add(socket);
    got.connections++;
    let answered = false;
    socket.on("error", () => {});
    socket.on("close", () => resolve());
    socket.on("data", (data) => {
      got.text += data.toString();
      if (answered || !got.text.includes(after)) return;
      answered = true;
      socket.write(reply);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  got.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  return Object.assign(got, {
    closed,
    async until(text: string) {
      while (!got.text.includes(text)) await new Promise((r) => setTimeout(r, 5));
    },
    [Symbol.dispose]() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  });
}

/** A body the test feeds, and whether it was cancelled. */
function fedBody(first?: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const { promise: cancelled, resolve } = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c), cancel: () => resolve() });
  if (first !== undefined) controller.enqueue(enc.encode(first));
  return { stream, cancelled, controller, push: (text: string) => controller.enqueue(enc.encode(text)) };
}

const upload = (body: unknown, more: RequestInit = {}) => ({ method: "LIST", body, duplex: "half", ...more }) as RequestInit;
const lengthOf = (text: string) => /\r\ncontent-length: (\d+)\r\n/i.exec(text)?.[1];
const isChunked = (text: string) => /\r\ntransfer-encoding: chunked\r\n/i.test(text);

Deno.test("a LIST with a streaming body is answered before the body ends, and the rest is still sent", async () => {
  for (const wrap of [false, true]) {
    using server = await uploadServer("one");
    const body = fedBody("one");
    const res = await (wrap ? fetch(new Request(server.url, upload(body.stream))) : fetch(server.url, upload(body.stream)));
    assertEquals([res.status, await res.text()], [200, "ok"]);
    assertEquals([isChunked(server.text), lengthOf(server.text)], [true, undefined]);
    body.push("two");
    await server.until("3\r\ntwo\r\n");
    body.controller.close();
    await server.until("0\r\n\r\n");
    assertStrictEquals(server.text.split("\r\n\r\n").slice(1).join("\r\n\r\n"), "3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n");
  }
});

Deno.test("a LIST with a streaming body is answered before the body starts", async () => {
  using server = await uploadServer("\r\n\r\n");
  assertStrictEquals(await (await fetch(server.url, upload(fedBody().stream))).text(), "ok");
});

Deno.test("a LIST whose Request was made from a string or a buffer has a Content-Length", async () => {
  for (const [body, length] of [["abc", "3"], [new Uint8Array(100_000).fill(97), "100000"]] as const) {
    using server = await uploadServer("a");
    assertStrictEquals(await (await fetch(new Request(server.url, { method: "LIST", body }))).text(), "ok");
    assertEquals([lengthOf(server.text), isChunked(server.text)], [length, false]);
  }
});

Deno.test("a large streaming LIST body arrives whole, whatever length the caller names", async () => {
  using server = await uploadServer("\r\n0\r\n\r\n");
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    pull: (c) => n === 100 ? c.close() : c.enqueue(new Uint8Array(50_000).fill(97 + n++ % 26)),
  });
  const res = await fetch(server.url, upload(body, { headers: { "content-length": "5" } }));
  assertStrictEquals(await res.text(), "ok");
  assertEquals([lengthOf(server.text), isChunked(server.text)], [undefined, true]);
  const sent = server.text.slice(server.text.indexOf("\r\n\r\n") + 4).replace(/[0-9A-Fa-f]+\r\n([a-z]*)\r\n/g, "$1");
  let expected = "";
  for (let i = 0; i < 100; i++) expected += String.fromCharCode(97 + i % 26).repeat(50_000);
  assertStrictEquals(sent === expected, true);
});

Deno.test("a streaming LIST body is read no faster than the server takes it", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      chunks++;
      c.enqueue(new Uint8Array(65536));
      await new Promise((r) => setTimeout(r, 0));
    },
  });
  const sent = assertRejects(
    () => fetch(`http://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/`, upload(body, { signal: controller.signal })),
    RangeError,
    "mine",
  );
  using _conn = await listener.accept();
  let before = -1;
  for (let i = 0; i < 40 && before !== chunks; i++) {
    before = chunks;
    await new Promise((r) => setTimeout(r, 200));
  }
  assertStrictEquals(chunks, before);
  controller.abort(new RangeError("mine"));
  await sent;
  listener.close();
});

Deno.test("a streaming LIST body that fails, or gives something else than bytes", async () => {
  for (const [spoil, message] of [
    [(c: ReadableStreamDefaultController) => c.error(new RangeError("mine")), "mine"],
    [(c: ReadableStreamDefaultController) => c.enqueue("text"), "expected typed ArrayBufferView"],
  ] as const) {
    using server = await uploadServer("never");
    const body = fedBody("one");
    const sent = fetch(server.url, upload(body.stream)).catch((e) => e);
    await server.until("one");
    spoil(body.controller);
    const err = await sent;
    assertEquals([err.name, err.message, err.cause.message], ["TypeError", "fetch failed", message]);
    await server.closed;
  }
  // After the response: the server must not take the body for a complete one.
  using server = await uploadServer("one", "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npart");
  const body = fedBody("one");
  const res = await fetch(server.url, upload(body.stream));
  const read = assertRejects(() => res.text(), Error);
  body.controller.error(new RangeError("mine"));
  await read;
  await server.closed;
  assertStrictEquals(server.text.includes("0\r\n\r\n"), false);
});

Deno.test("cancelling the response or aborting a LIST stops its streaming body", async () => {
  const open = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1\r\na\r\n";
  for (const wrap of [false, true]) {
    using server = await uploadServer("one", open);
    const body = fedBody("one");
    const sent = wrap ? fetch(new Request(server.url, upload(body.stream))) : fetch(server.url, upload(body.stream));
    await (await sent).body!.cancel();
    await Promise.all([body.cancelled, server.closed]);
  }
  {
    using server = await uploadServer("one", open);
    const body = fedBody("one");
    const controller = new AbortController();
    const res = await fetch(server.url, upload(body.stream, { signal: controller.signal }));
    controller.abort(new RangeError("mine"));
    await assertRejects(() => res.text(), RangeError, "mine");
    await Promise.all([body.cancelled, server.closed]);
  }
  // Also when the whole response is there already. (buno then stops the body, Deno sends the rest.)
  using server = await uploadServer("one");
  const body = fedBody("one");
  const controller = new AbortController();
  const res = await fetch(server.url, upload(body.stream, { signal: controller.signal }));
  controller.abort(new RangeError("mine"));
  await assertRejects(() => res.text(), RangeError, "mine");
});

Deno.test("a streaming LIST body is not sent again after a redirect", async () => {
  using target = await uploadServer("\r\n\r\n");
  for (const status of [303, 302, 307]) {
    for (const wrap of [false, true]) {
      using server = await uploadServer("one", `HTTP/1.1 ${status} X\r\nlocation: ${target.url}\r\ncontent-length: 0\r\n\r\n`);
      const init = upload(fedBody("one").stream);
      const sent = () => wrap ? fetch(new Request(server.url, init)) : fetch(server.url, init);
      if (status !== 303) await assertRejects(sent, TypeError, "Fetch failed: Can not redeliver a streaming request body after a redirect");
      else if (!wrap) assertStrictEquals(await (await sent()).text(), "ok");
    }
  }
  assertEquals([target.connections, target.text.split("\r\n")[0]], [1, "GET / HTTP/1.1"]);
});

Deno.test("a LIST with a string body is sent again after a 307, also from a Request", async () => {
  await withServer(echo, async (target) => {
    await withServer(() => new Response(null, { status: 307, headers: { location: `${target}/to` } }), async (base) => {
      const init = { method: "LIST", body: "b" };
      for (const sent of [fetch(base, init), fetch(new Request(base, init)), fetch(base, new Request(base, init))]) {
        assertEquals(await (await sent).json(), { method: "LIST", url: "/to", body: "b", x: null, extra: [] });
      }
    });
  });
});

Deno.test("a LIST on a kept-alive connection the server drops is sent again", async () => {
  await using server = rawServer("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok", (request) => request === 2);
  for (let i = 0; i < 4; i++) {
    const res = await fetch(server.url, { method: "LIST", body: "b" });
    assertStrictEquals(await res.text(), "ok");
  }
});

Deno.test("a LIST whose response breaks off on a kept-alive connection is not sent again", async () => {
  let requests = 0;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", () => {
      if (++requests !== 2) return void socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npart");
      setTimeout(() => socket.resetAndDestroy(), 50);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    assertStrictEquals(await (await fetch(base, { method: "LIST" })).text(), "ok");
    const res = await fetch(base, { method: "LIST" });
    assertStrictEquals(res.status, 200);
    await assertRejects(() => res.text(), TypeError, "error reading a body from connection");
    await new Promise((r) => setTimeout(r, 100));
    assertStrictEquals(requests, 2);
  } finally {
    server.close();
  }
});

Deno.test("LIST sends a caller's Host with allowHost only, also after a redirect", async () => {
  await withServer((req) => Response.json([req.method, req.headers.get("host")]), async (target) => {
    await withServer(() => new Response(null, { status: 307, headers: { location: target } }), async (base) => {
      for (const allowHost of [true, false]) {
        using client = Deno.createHttpClient({ allowHost });
        for (const to of [target, base]) {
          const res = await fetch(to, { client, method: "LIST", headers: { host: "vault.example" } });
          assertEquals(await res.json(), ["LIST", allowHost ? "vault.example" : new URL(target).host]);
        }
      }
    });
  });
});

Deno.test("LIST responses: no content, an error status, and a refused connection", async () => {
  const empty = await captured((base) => fetch(base, { method: "LIST" }), "HTTP/1.1 204 No Content\r\n\r\n");
  assertEquals([empty.res.status, empty.res.body, empty.body], [204, null, ""]);
  const missing = await captured((base) => fetch(base, { method: "LIST" }), "HTTP/1.1 404 Not Found\r\ncontent-length: 1\r\n\r\nx");
  assertEquals([missing.res.ok, missing.res.status, missing.res.statusText, missing.body], [false, 404, "Not Found", "x"]);
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  await assertRejects(() => fetch(`http://127.0.0.1:${port}/`, { method: "LIST" }), TypeError, "fetch failed");
  const reason = new Error("stop");
  await assertRejects(() => fetch(url, { method: "LIST", signal: AbortSignal.abort(reason) }), Error, "stop");
});

for (const hostname of ["127.0.0.1", "0.0.0.0", "localhost"]) {
  Deno.test(`LIST round trip through Deno.serve on ${hostname}`, async () => {
    await withServer(echo, async (base) => {
      const get = async (init: RequestInit) => await (await fetch(`${base}/a?b=1`, init)).json();
      const expected = { url: "/a?b=1", x: null, extra: [] };
      assertEquals(await get({ method: "LIST" }), { ...expected, method: "LIST", body: "" });
      assertEquals(await get({ method: "list", body: "hi", headers: { "x-test": "1" } }), { ...expected, method: "list", body: "hi", x: "1" });
      assertEquals(await get({ method: "patch", body: enc.encode("p") }), { ...expected, method: "patch", body: "p" });
      assertEquals(await get({ method: "REPORT" }), { ...expected, method: "REPORT", body: "" });
      const res = await fetch(new Request(`${base}/r`, { method: "LIST" }));
      assertEquals([(await res.json()).method, new URL(res.url).pathname, res.redirected], ["LIST", "/r", false]);
    }, hostname);
  });
}

Deno.test("LIST reaches a wildcard Deno.serve through the machine's own address", async () => {
  const own = Deno.networkInterfaces().find((i) => i.family === "IPv4" && !i.address.startsWith("127."))?.address;
  if (own === undefined) return;
  await withServer(echo, async (base) => {
    const res = await fetch(`http://${own}:${new URL(base).port}/`, { method: "LIST" });
    assertStrictEquals((await res.json()).method, "LIST");
  }, "0.0.0.0");
});

Deno.test("the handler's LIST request can be cloned and wrapped", async () => {
  await withServer(
    async (req) => Response.json([req.clone().method, new Request(req).method, await new Request(req.url, { method: req.method }).text()]),
    async (base) => assertEquals(await (await fetch(base, { method: "LIST" })).json(), ["LIST", "LIST", ""]),
  );
});

Deno.test("redirects keep LIST, except 303", async () => {
  await withServer(echo, async (target) => {
    for (const [status, method] of [[301, "LIST"], [302, "LIST"], [303, "GET"], [307, "LIST"], [308, "LIST"]] as const) {
      await withServer(() => new Response(null, { status, headers: { location: `${target}/to` } }), async (base) => {
        const res = await fetch(base, { method: "LIST" });
        const got = await res.json();
        assertEquals([status, got.method, got.url, res.redirected], [status, method, "/to", true]);
      });
    }
  });
});

Deno.test("LIST through a direct-TCP client", async () => {
  await withServer(echo, async (base) => {
    using client = Deno.createHttpClient({
      proxy: { transport: "tcp", hostname: "127.0.0.1", port: Number(new URL(base).port) },
    });
    const res = await fetch("http://vault.invalid/v1", { client, method: "LIST" });
    assertEquals([(await res.json()).method, res.url], ["LIST", "http://vault.invalid/v1"]);
  });
});

Deno.test("LIST over TLS: a private CA, and an untrusted one", async () => {
  using client = Deno.createHttpClient({ caCerts: [caCert] });
  // A server that is not Deno.serve's sees the request line itself.
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: serverCert, key: serverKey });
  const served = (async () => {
    const conn = await listener.accept();
    const buf = new Uint8Array(4096);
    const text = dec.decode(buf.subarray(0, (await conn.read(buf)) ?? 0));
    await conn.write(enc.encode("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"));
    conn.close();
    return text.split("\r\n")[0];
  })();
  const raw = await fetch(`https://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/v1`, { client, method: "LIST" });
  assertEquals([await raw.text(), await served], ["ok", "LIST /v1 HTTP/1.1"]);
  listener.close();
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", cert: serverCert, key: serverKey, onListen() {} }, echo);
  try {
    const base = `https://127.0.0.1:${(server.addr as Deno.NetAddr).port}/s`;
    assertStrictEquals((await (await fetch(base, { client, method: "LIST" })).json()).method, "LIST");
    await assertRejects(() => fetch(base, { method: "LIST" }), TypeError, "fetch failed");
  } finally {
    await server.shutdown();
  }
});
