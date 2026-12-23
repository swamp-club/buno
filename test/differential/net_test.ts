// Raw networking: Deno.connect / Deno.listen over TCP and Unix sockets,
// Deno.connectTls / Deno.listenTls / Deno.startTls. Error cases compare the
// class, Deno's exact message and `code`.

import { assert, assertEquals, assertRejects, assertStrictEquals, assertThrows, errorShape } from "./_assert.ts";
import { runScript } from "./_child.ts";
import { caCert as CA, clientKey as CLIENT_KEY, serverCert as CERT, serverKey as KEY } from "./_tls.ts";

const unix = Deno.build.os !== "windows";

/** Deno's getaddrinfo failure: Rust's gai_strerror text, or the OS error on Windows. */
function assertLookupMessage(message: string) {
  if (unix) assert(message.startsWith("failed to lookup address information: "), message);
  else assertEquals(message, "No such host is known. (os error 11001)");
}
const enc = new TextEncoder();
const dec = new TextDecoder();

async function asyncErrorShape(p: Promise<unknown>): Promise<[string, string, unknown]> {
  try {
    await p;
  } catch (err) {
    const e = err as Error & { code?: unknown };
    return [e?.constructor?.name ?? typeof err, e?.message ?? String(err), e?.code];
  }
  throw new Error("expected promise to reject");
}

function codeOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "no throw";
}

async function readAll(conn: Deno.Conn): Promise<string> {
  const buf = new Uint8Array(1024);
  let out = "";
  for (;;) {
    const n = await conn.read(buf);
    if (n === null) return out;
    out += dec.decode(buf.subarray(0, n));
  }
}

async function readN(conn: Deno.Conn, count: number): Promise<string> {
  const buf = new Uint8Array(count);
  let off = 0;
  while (off < count) {
    const n = await conn.read(buf.subarray(off));
    if (n === null) throw new Error(`EOF after ${off} of ${count} bytes`);
    off += n;
  }
  return dec.decode(buf);
}

async function tcpPair(): Promise<[Deno.TcpConn, Deno.TcpConn, Deno.Listener]> {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const [server, client] = await Promise.all([listener.accept(), Deno.connect({ hostname: "127.0.0.1", port })]);
  return [server as Deno.TcpConn, client, listener];
}

Deno.test("TCP echo: addresses, read/write counts, EOF and empty buffers", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const addr = listener.addr as Deno.NetAddr;
  assertEquals(Object.keys(addr), ["hostname", "port", "transport"]);
  assertEquals([addr.hostname, addr.transport], ["127.0.0.1", "tcp"]);
  assertStrictEquals(Object.getPrototypeOf(addr), null, "TCP addresses have no prototype");
  assertStrictEquals(listener.addr, listener.addr, "addr is the same object each time");
  const server = (async () => {
    const conn = await listener.accept();
    const buf = new Uint8Array(64);
    for (;;) {
      const n = await conn.read(buf);
      if (n === null) break;
      await conn.write(buf.subarray(0, n));
    }
    conn.close();
    return [conn.localAddr, conn.remoteAddr] as Deno.NetAddr[];
  })();
  const conn = await Deno.connect({ port: addr.port });
  assertEquals((conn.remoteAddr as Deno.NetAddr).port, addr.port);
  assertStrictEquals(Object.getPrototypeOf(conn.localAddr), null);
  assertStrictEquals(conn.localAddr, conn.localAddr);
  assertEquals(conn.remoteAddr.transport, "tcp");
  assertStrictEquals(await conn.write(enc.encode("hello")), 5);
  assertStrictEquals(await conn.write(new Uint8Array(0)), 0);
  assertStrictEquals(await conn.read(new Uint8Array(0)), 0);
  assertEquals(await readN(conn, 5), "hello");
  await conn.closeWrite();
  assertStrictEquals(await conn.read(new Uint8Array(8)), null);
  assertStrictEquals(await conn.read(new Uint8Array(8)), null, "EOF repeats");
  const [local, remote] = await server;
  assertEquals(local.port, addr.port);
  assertEquals(remote.port, (conn.localAddr as Deno.NetAddr).port);
  conn.close();
  listener.close();
});

Deno.test("conn and listener classes and prototype members", async () => {
  const [server, client, listener] = await tcpPair();
  assertEquals(client.constructor.name, "TcpConn");
  assertEquals(listener.constructor.name, "Listener");
  const conn = Object.getPrototypeOf(Object.getPrototypeOf(client));
  assertEquals(conn.constructor.name, "Conn");
  assertEquals(
    Object.getOwnPropertyNames(conn).sort(),
    ["closeWrite", "close", "constructor", "localAddr", "read", "readable", "ref", "remoteAddr", "unref", "writable", "write"]
      .sort(),
  );
  assert(typeof conn[Symbol.dispose] === "function");
  assertEquals(Object.getOwnPropertyNames(Object.getPrototypeOf(client)).sort(), ["constructor", "setKeepAlive", "setNoDelay"]);
  assertEquals(
    Object.getOwnPropertyNames(Object.getPrototypeOf(listener)).sort(),
    ["accept", "addr", "close", "constructor", "next", "ref", "return", "unref"],
  );
  assert(listener[Symbol.asyncIterator]() === (listener as unknown));
  client.setNoDelay(true);
  client.setKeepAlive(true);
  client.setNoDelay();
  server.close();
  client.close();
  listener.close();
});

Deno.test("listen defaults, validation and bind errors", () => {
  const any = Deno.listen({ port: 0 });
  assertEquals((any.addr as Deno.NetAddr).hostname, "0.0.0.0");
  any.close();
  const str = Deno.listen({ hostname: "127.0.0.1", port: "0" as unknown as number });
  str.close();
  assertEquals(errorShape(() => Deno.listen({ port: 70000 })), ["RangeError", "Invalid port (out of range): 70000"]);
  assertEquals(errorShape(() => Deno.listen({ port: -1 })), ["RangeError", "Invalid port (out of range): -1"]);
  assertEquals(errorShape(() => Deno.listen({ transport: "udp" } as unknown as Deno.ListenOptions)), [
    "ReferenceError",
    "transport is not defined",
  ]);
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  const inUse = errorShape(() => Deno.listen({ hostname: "127.0.0.1", port }));
  assertEquals(inUse[0], "AddrInUse");
  if (Deno.build.os === "linux") assertEquals(inUse[1], "Address already in use (os error 98)");
  assertEquals(codeOf(() => Deno.listen({ hostname: "127.0.0.1", port })), "EADDRINUSE");
  l.close();
  // The port is free again as soon as close() returns.
  Deno.listen({ hostname: "127.0.0.1", port }).close();
  assertThrows(() => l.close(), Deno.errors.BadResource, "Bad resource ID");
  const lookup = errorShape(() => Deno.listen({ hostname: "nonexistent.invalid", port: 0 }));
  assertEquals(lookup[0], "Error");
  assertLookupMessage(lookup[1]);
});

Deno.test("connect errors: refused, bad port, empty host, lookup, transport", async () => {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  l.close();
  const refused = await asyncErrorShape(Deno.connect({ hostname: "127.0.0.1", port }));
  assertEquals([refused[0], refused[2]], ["ConnectionRefused", "ECONNREFUSED"]);
  if (Deno.build.os === "linux") assertEquals(refused[1], "Connection refused (os error 111)");
  assertEquals(await asyncErrorShape(Deno.connect({ port: 70000 })), [
    "RangeError",
    "Invalid port (out of range): 70000",
    undefined,
  ]);
  assertEquals(await asyncErrorShape(Deno.connect({ hostname: "", port: 1 })), [
    "URIError",
    "invalid empty host: ''",
    undefined,
  ]);
  const lookup = await asyncErrorShape(Deno.connect({ hostname: "nonexistent.invalid", port: 80 }));
  assertEquals(lookup[0], "Error");
  assertLookupMessage(lookup[1]);
  assertEquals(await asyncErrorShape(Deno.connect({ transport: "udp", port: 1 } as unknown as Deno.ConnectOptions)), [
    "ReferenceError",
    "transport is not defined",
    undefined,
  ]);
  const ac = new AbortController();
  const reason = new Error("stop");
  ac.abort(reason);
  await assertRejects(() => Deno.connect({ hostname: "127.0.0.1", port, signal: ac.signal }), Error, "stop");
});

Deno.test("closeWrite half-closes; writes after it fail with BrokenPipe", async () => {
  const [server, client, listener] = await tcpPair();
  await client.write(enc.encode("ping"));
  assertStrictEquals(await client.closeWrite(), null as unknown as void);
  await client.closeWrite(); // second call is a no-op
  assertEquals(await readN(server, 4), "ping");
  assertStrictEquals(await server.read(new Uint8Array(4)), null);
  // The other direction still works.
  await server.write(enc.encode("pong"));
  assertEquals(await readN(client, 4), "pong");
  // Windows reports WSAESHUTDOWN: a plain Error with code EPIPE.
  const pipe = unix ? "BrokenPipe" : "Error";
  const [cls0, , code0] = await asyncErrorShape(client.write(new Uint8Array(0)));
  assertEquals([cls0, code0], [pipe, "EPIPE"], "even an empty write fails");
  const [cls, msg, code] = await asyncErrorShape(client.write(enc.encode("x")));
  assertEquals([cls, code], [pipe, "EPIPE"]);
  if (Deno.build.os === "linux") assertEquals(msg, "Broken pipe (os error 32)");
  server.close();
  client.close();
  listener.close();
});

Deno.test("close: pending read is Interrupted, peer sees EOF, later calls BadResource", async () => {
  const [server, client, listener] = await tcpPair();
  const pending = client.read(new Uint8Array(8));
  client.close();
  assertEquals(await asyncErrorShape(pending), ["Interrupted", "operation canceled", "EINTR"]);
  assertStrictEquals(await server.read(new Uint8Array(8)), null);
  assertEquals(errorShape(() => client.close()), ["BadResource", "Bad resource ID"]);
  assertEquals(await asyncErrorShape(client.read(new Uint8Array(1))), ["BadResource", "Bad resource ID", undefined]);
  assertEquals(await asyncErrorShape(client.write(new Uint8Array(1))), ["BadResource", "Bad resource ID", undefined]);
  assertEquals(await asyncErrorShape(client.closeWrite()), ["BadResource", "Bad resource ID", undefined]);
  assertEquals(errorShape(() => client.setNoDelay(true)), ["BadResource", "Bad resource ID"]);
  assertEquals(client.localAddr.transport, "tcp");
  client.ref();
  client.unref();
  client[Symbol.dispose]();
  server.close();
  listener.close();
});

Deno.test("accept: one at a time, close rejects it, iterator and dispose", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const first = listener.accept();
  assertEquals(await asyncErrorShape(listener.accept()), ["Busy", "Another accept task is ongoing", undefined]);
  const c1 = await Deno.connect({ hostname: "127.0.0.1", port });
  (await first).close();
  c1.close();

  const it = listener[Symbol.asyncIterator]();
  const nextP = it.next();
  const c2 = await Deno.connect({ hostname: "127.0.0.1", port });
  const r = await nextP;
  assertEquals(r.done, false);
  (r.value as Deno.Conn).close();
  c2.close();

  const pending = listener.accept();
  listener.close();
  assertEquals(await asyncErrorShape(pending), ["BadResource", "Listener has been closed", undefined]);
  assertEquals(await asyncErrorShape(listener.accept()), ["BadResource", "Listener has been closed", undefined]);
  assertEquals(await it.next(), { value: undefined, done: true });
  listener[Symbol.dispose](); // no-op after close

  {
    using l2 = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    assertEquals(l2.addr.transport, "tcp");
  }
  const l3 = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  let n = 0;
  const loop = (async () => {
    for await (const conn of l3) {
      conn.close();
      if (++n === 2) break; // return() closes the listener
    }
  })();
  const p3 = (l3.addr as Deno.NetAddr).port;
  (await Deno.connect({ hostname: "127.0.0.1", port: p3 })).close();
  (await Deno.connect({ hostname: "127.0.0.1", port: p3 })).close();
  await loop;
  assertEquals(await asyncErrorShape(l3.accept()), ["BadResource", "Listener has been closed", undefined]);
});

Deno.test("readable/writable streams echo and close the conn", async () => {
  const [server, client, listener] = await tcpPair();
  const echo = server.readable.pipeTo(server.writable);
  const writer = client.writable.getWriter();
  const reader = client.readable.getReader();
  await writer.write(enc.encode("streams"));
  let got = "";
  while (got.length < 7) {
    const { value, done } = await reader.read();
    assert(!done);
    got += dec.decode(value);
  }
  assertEquals(got, "streams");
  await reader.cancel(); // closes the client conn → the server sees EOF
  await echo;
  assertEquals(errorShape(() => server.close()), ["BadResource", "Bad resource ID"]);
  assertEquals(errorShape(() => client.close()), ["BadResource", "Bad resource ID"]);
  listener.close();
});

Deno.test({ name: "Unix socket request/response (control-socket pattern)", ignore: !unix }, async () => {
  const dir = Deno.makeTempDirSync({ prefix: "buno_net_" });
  const path = `${dir}/control.sock`;
  try {
    const listener = Deno.listen({ transport: "unix", path });
    assertEquals(listener.addr, { transport: "unix", path });
    assertEquals(Object.keys(listener.addr), ["transport", "path"]);
    assertStrictEquals(Object.getPrototypeOf(listener.addr), Object.prototype, "Unix addresses are plain objects");
    assert(Deno.statSync(path).isSocket);
    const inUse = errorShape(() => Deno.listen({ transport: "unix", path }));
    assertEquals(inUse[0], "AddrInUse");
    const server = (async () => {
      for await (const conn of listener) {
        assertEquals(conn.localAddr, { transport: "unix", path });
        assertEquals(conn.remoteAddr, { transport: "unix", path: null });
        const req = JSON.parse(await readAll(conn));
        await conn.write(enc.encode(JSON.stringify({ ok: true, echo: req.cmd }) + "\n"));
        conn.close();
      }
    })();
    for (const cmd of ["status", "snapshot"]) {
      const conn = await Deno.connect({ transport: "unix", path });
      assertEquals(conn.constructor.name, "UnixConn");
      assertEquals(conn.remoteAddr, { transport: "unix", path });
      assertEquals(conn.localAddr, { transport: "unix", path: null });
      await conn.write(enc.encode(JSON.stringify({ cmd })));
      await conn.closeWrite();
      assertEquals(JSON.parse(await readAll(conn)), { ok: true, echo: cmd });
      conn.close();
    }
    const busy = listener.accept();
    assertEquals(await asyncErrorShape(listener.accept()), ["Busy", "Listener already in use", undefined]);
    listener.close();
    await busy.catch(() => {});
    await server;
    assertThrows(() => Deno.statSync(path), Deno.errors.NotFound);
    const missing = await asyncErrorShape(Deno.connect({ transport: "unix", path }));
    assertEquals([missing[0], missing[2]], ["NotFound", "ENOENT"]);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test({ name: "reusePort lets two listeners share a port on Linux", ignore: Deno.build.os !== "linux" }, async () => {
  // reusePort is unstable in Deno (--unstable-net), so it runs in a child.
  const r = await runScript(
    `
    const opts = { hostname: "127.0.0.1", port: 0, reusePort: true };
    const l1 = Deno.listen(opts);
    const port = l1.addr.port;
    const l2 = Deno.listen({ ...opts, port });
    let plain = "none";
    try { Deno.listen({ hostname: "127.0.0.1", port }); } catch (e) { plain = e.constructor.name; }
    const seen = new Set();
    const serve = async (l, id) => { for await (const c of l) { seen.add(id); c.close(); } };
    const done = [serve(l1, 1), serve(l2, 2)];
    for (let i = 0; i < 500 && seen.size < 2; i++) {
      (await Deno.connect({ hostname: "127.0.0.1", port })).close();
      await new Promise((r) => setTimeout(r, 2));
    }
    l1.close();
    l2.close();
    await Promise.all(done);
    console.log(plain, seen.size);
  `,
    {},
    ["--unstable-net"],
  );
  assertEquals([r.code, r.stdout.trim(), r.stderr], [0, "AddrInUse 2", ""]);
});

Deno.test("an unref'd listener or conn does not keep the process alive", async () => {
  const r = await runScript(`
    const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    l.unref();
    l.accept().then(() => console.log("accepted"));
    console.log("waiting");
  `);
  assertEquals([r.code, r.stdout.trim()], [0, "waiting"]);
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  const accepted = l.accept();
  // Not top-level await: Deno keeps a module with a pending top-level await
  // alive even when the op it waits on is unref'd.
  const r2 = await runScript(`
    async function main() {
      const c = await Deno.connect({ hostname: "127.0.0.1", port: ${port} });
      c.unref();
      await c.read(new Uint8Array(1));
      console.log("unreachable");
    }
    main();
  `);
  (await accepted).close();
  l.close();
  assertEquals([r2.code, r2.stdout.trim()], [0, ""]);
  const r3 = await runScript(`
    const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    console.log("idle listener");
  `);
  assertEquals([r3.code, r3.stdout.trim()], [0, "idle listener"]);
});

async function tlsPair(alpn?: { server: string[]; client: string[] }): Promise<[Deno.TlsConn, Deno.TlsConn]> {
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY, alpnProtocols: alpn?.server });
  const port = (listener.addr as Deno.NetAddr).port;
  const pair = await Promise.all([
    listener.accept(),
    Deno.connectTls({ hostname: "localhost", port, caCerts: [CA], alpnProtocols: alpn?.client }),
  ]);
  listener.close();
  return pair;
}

Deno.test("connectTls/listenTls with a custom CA: ALPN, echo, close_notify", async () => {
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY });
  assertEquals(listener.constructor.name, "TlsListener");
  assertEquals(listener.addr.transport, "tcp");
  listener.close();
  const [server, client] = await tlsPair({ server: ["h2", "buno"], client: ["buno"] });
  assertEquals(client.constructor.name, "TlsConn");
  const hs = await client.handshake();
  assertStrictEquals(Object.getPrototypeOf(hs), null, "handshake info has no prototype");
  assertEquals({ ...hs }, { alpnProtocol: "buno" });
  assertEquals({ ...(await server.handshake()) }, { alpnProtocol: "buno" });
  assertStrictEquals(Object.getPrototypeOf(client.remoteAddr), null);
  assertEquals({ ...(await client.handshake()) }, { alpnProtocol: "buno" }, "handshake() can be called again");
  await client.write(enc.encode("over tls"));
  assertEquals(await readN(server, 8), "over tls");
  // A write may write less than asked (Deno's TLS writes do), so loop.
  const big = new Uint8Array(1 << 20).fill(7);
  const w = (async () => {
    let off = 0;
    while (off < big.length) off += await server.write(big.subarray(off));
    return off;
  })();
  let got = 0;
  const buf = new Uint8Array(65536);
  while (got < big.length) got += (await client.read(buf))!;
  assertStrictEquals(await w, big.length);
  await client.closeWrite();
  assertStrictEquals(await server.read(new Uint8Array(1)), null);
  assertStrictEquals(await client.write(new Uint8Array(0)), 0);
  assertEquals(await asyncErrorShape(client.write(new Uint8Array(1))), ["NotConnected", "not connected", "ENOTCONN"]);
  server.close();
  assertStrictEquals(await client.read(new Uint8Array(1)), null);
  client.close();
  assertEquals(await asyncErrorShape(client.handshake()), ["BadResource", "Listener has been closed", undefined]);
  const [s2, c2] = await tlsPair();
  assertEquals({ ...(await c2.handshake()) }, { alpnProtocol: null });
  s2.close();
  c2.close();
});

Deno.test("TLS certificate failures surface on handshake, read and write", async () => {
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY });
  const port = (listener.addr as Deno.NetAddr).port;
  // No caCerts: the test CA is not a default root.
  const accepted = listener.accept();
  const conn = await Deno.connectTls({ hostname: "localhost", port });
  const unknown = ["InvalidData", "invalid peer certificate: UnknownIssuer", undefined];
  assertEquals(await asyncErrorShape(conn.handshake()), unknown);
  assertEquals(await asyncErrorShape(conn.read(new Uint8Array(1))), unknown);
  assertEquals(await asyncErrorShape(conn.write(new Uint8Array(1))), unknown);
  conn.close();
  (await accepted).close();
  // Wrong name, through startTls.
  const accepted2 = listener.accept();
  const tcp = await Deno.connect({ hostname: "127.0.0.1", port });
  const tls = await Deno.startTls(tcp, { hostname: "example.com", caCerts: [CA] });
  const [cls, msg] = await asyncErrorShape(tls.handshake());
  assertEquals(cls, "InvalidData");
  assert(msg.startsWith('invalid peer certificate: certificate not valid for name "example.com"'), msg);
  tls.close();
  (await accepted2).close();
  // An IP address is checked against the IP SAN.
  const accepted3 = listener.accept();
  const byIp = await Deno.connectTls({ hostname: "127.0.0.1", port, caCerts: [CA] });
  assertEquals({ ...(await byIp.handshake()) }, { alpnProtocol: null });
  byIp.close();
  (await accepted3).close();
  listener.close();
});

Deno.test("close() cancels a pending TLS handshake with Interrupted", async () => {
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY });
  const port = (listener.addr as Deno.NetAddr).port;
  // A plain TCP client that never sends a ClientHello.
  const raw = await Deno.connect({ hostname: "127.0.0.1", port });
  const conn = await listener.accept();
  const handshake = conn.handshake();
  conn.close();
  assertEquals(await asyncErrorShape(handshake), ["Interrupted", "operation canceled", "EINTR"]);
  raw.close();
  listener.close();
});

Deno.test("startTls upgrades a plain conn; the TCP conn is consumed", async () => {
  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY, alpnProtocols: ["smtp"] });
  const port = (listener.addr as Deno.NetAddr).port;
  const accepted = listener.accept();
  const tcp = await Deno.connect({ hostname: "127.0.0.1", port });
  const tls = await Deno.startTls(tcp, { hostname: "localhost", caCerts: [CA], alpnProtocols: ["smtp"] });
  const server = await accepted;
  assertEquals({ ...(await tls.handshake()) }, { alpnProtocol: "smtp" });
  await tls.write(enc.encode("EHLO"));
  assertEquals(await readN(server, 4), "EHLO");
  assertEquals(await asyncErrorShape(tcp.read(new Uint8Array(1))), ["BadResource", "Bad resource ID", undefined]);
  assertEquals(errorShape(() => tcp.close()), ["BadResource", "Bad resource ID"]);
  assertEquals(await asyncErrorShape(Deno.startTls(tcp)), ["BadResource", "Bad resource ID", undefined]);
  tls.close();
  server.close();

  listener.close();

  // A pending read on the TCP conn makes startTls fail with Busy; the read
  // itself still completes (here with the peer's EOF).
  const [server2, tcp2, plain] = await tcpPair();
  const reading = tcp2.read(new Uint8Array(1));
  assertEquals(await asyncErrorShape(Deno.startTls(tcp2, { hostname: "localhost" })), [
    "Busy",
    "TCP stream is currently in use",
    undefined,
  ]);
  server2.close();
  assertStrictEquals(await reading, null);
  assertEquals(errorShape(() => tcp2.close()), ["BadResource", "Bad resource ID"]);
  plain.close();
});

Deno.test("TLS option validation", async () => {
  assertEquals(await asyncErrorShape(Deno.connectTls({ hostname: "256.0.0.0", port: 1 })), [
    "TypeError",
    "Invalid hostname: '256.0.0.0'",
    undefined,
  ]);
  assertEquals(await asyncErrorShape(Deno.connectTls({ hostname: "localhost", port: 1, cert: CERT })), [
    "TypeError",
    "If `cert` is specified, `key` must be specified as well for `Deno.connectTls`",
    undefined,
  ]);
  assertEquals(await asyncErrorShape(Deno.connectTls({ hostname: "localhost", port: 1, cert: "bad", key: KEY })), [
    "InvalidData",
    "No certificates found in certificate data",
    undefined,
  ]);
  assertEquals(await asyncErrorShape(Deno.connectTls({ hostname: "localhost", port: 1, cert: CERT, key: "" })), [
    "InvalidData",
    "No keys found in key data",
    undefined,
  ]);
  assertEquals(errorShape(() => Deno.listenTls({ port: 0 } as unknown as Parameters<typeof Deno.listenTls>[0])), [
    "TypeError",
    "A key and certificate are required for `Deno.listenTls`",
  ]);
  const pem = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
  const listenError = (cert: string, key: string) => {
    try {
      Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert, key }).close();
      return undefined;
    } catch (e) {
      return [(e as Error).name, (e as Error).message];
    }
  };
  // Not base64: InvalidData, the certificate first.
  const [textCert, textKey] = [pem("CERTIFICATE", "****"), pem("PRIVATE KEY", "****")];
  const certDecode = ["InvalidData", "Unable to decode certificate"];
  const keyDecode = ["InvalidData", "Unable to decode key"];
  for (const body of ["****", "A", "AAAAA", "=", "AA=", "AAA==", "AAAA====", "A-_A"]) {
    assertEquals(listenError(pem("CERTIFICATE", body), KEY), certDecode, body);
    assertEquals(listenError(CERT, pem("PRIVATE KEY", body)), keyDecode, body);
  }
  assertEquals(listenError(textCert, textKey), certDecode);
  assertEquals(listenError(CERT + textCert, KEY), certDecode);
  assertEquals(listenError(CERT, KEY + textKey), keyDecode);
  // Base64 of something else (Deno 2.9.9 ignores nonzero trailing bits, as in
  // "INVALID"): a plain Error, the key first.
  const [badCert, badKey] = [pem("CERTIFICATE", "INVALID"), pem("PRIVATE KEY", "INVALID")];
  const certParse = ["Error", "invalid peer certificate: BadEncoding"];
  const keyParse = ["Error", "unexpected error: failed to parse private key as RSA, ECDSA, or EdDSA"];
  for (const body of ["INVALID", "INVALID=", "", "AA", "AA==", "AB==", "AA AA", "AAAA"]) {
    assertEquals(listenError(pem("CERTIFICATE", body), KEY), certParse, body);
    assertEquals(listenError(CERT, pem("PRIVATE KEY", body)), keyParse, body);
  }
  assertEquals(listenError(badCert, badKey), keyParse);
  assertEquals(listenError(badCert, textKey), keyDecode);
  assertEquals(listenError(badCert + CERT, KEY), certParse);
  assertEquals(listenError(CERT, badKey + KEY), keyParse);
  assertEquals(listenError(CERT, CLIENT_KEY), ["Error", "keys may not be consistent: KeyMismatch"]);
  // Only the first certificate and key are parsed, and padding is optional.
  assertEquals(listenError(CERT + badCert, KEY + badKey), undefined);
  assertEquals(listenError(CERT.replace(/=+(?=\n-----END)/, ""), KEY), undefined);
  // Other labels do not count.
  assertEquals(listenError(CERT.replaceAll("CERTIFICATE", "TRUSTED CERTIFICATE"), KEY), [
    "InvalidData",
    "No certificates found in certificate data",
  ]);
  assertEquals(listenError(CERT, KEY.replaceAll("PRIVATE KEY", "ENCRYPTED PRIVATE KEY")), [
    "InvalidData",
    "No keys found in key data",
  ]);
  assertEquals(
    errorShape(() => Deno.listenTls({ transport: "unix", path: "/x", cert: CERT, key: KEY } as unknown as Parameters<typeof Deno.listenTls>[0])),
    ["TypeError", "Unsupported transport: 'unix'"],
  );
  const l = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY });
  const port = (l.addr as Deno.NetAddr).port;
  assertThrows(() => Deno.listenTls({ hostname: "127.0.0.1", port, cert: CERT, key: KEY }), Deno.errors.AddrInUse);
  l.close();
  const refused = await asyncErrorShape(Deno.connectTls({ hostname: "127.0.0.1", port, caCerts: [CA] }));
  assertEquals([refused[0], refused[2]], ["ConnectionRefused", "ECONNREFUSED"]);
  // connectTls decodes the pair before connecting and parses it after.
  const connectError = async (port: number, cert: string, key: string) =>
    (await asyncErrorShape(Deno.connectTls({ hostname: "127.0.0.1", port, cert, key }))).slice(0, 2);
  assertEquals(await connectError(port, textCert, KEY), certDecode);
  assertEquals((await connectError(port, badCert, KEY))[0], "ConnectionRefused");
  const open = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const openPort = (open.addr as Deno.NetAddr).port;
  assertEquals(await connectError(openPort, badCert, KEY), certParse);
  assertEquals(await connectError(openPort, CERT, badKey), keyParse);
  open.close();
});

Deno.test("PEM is read line by line: certificates, keys and caCerts", async () => {
  const missingEnd = 'section end "CERTIFICATE" missing';
  const listenError = (cert: string, key = KEY) => {
    try {
      Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert, key }).close();
      return undefined;
    } catch (e) {
      return [(e as Error).name, (e as Error).message];
    }
  };
  // Cut short after the first certificate, as by a full disk.
  assertEquals(listenError(CERT + CA.slice(0, 200)), ["InvalidData", "Unable to decode certificate"]);
  assertEquals(listenError(CERT, KEY.slice(0, 100)), ["InvalidData", "Unable to decode key"]);
  // A block starts at the start of a line.
  const none = ["InvalidData", "No certificates found in certificate data"];
  assertEquals([listenError(CERT.replace(/^/gm, "  ")), listenError(`\ufeff${CERT}`)], [none, none]);
  assertEquals(listenError(`subject=x\r\n${CERT}`.replace(/\r?\n/g, "\r\n")), undefined);

  const listener = Deno.listenTls({ hostname: "127.0.0.1", port: 0, cert: CERT, key: KEY });
  const { port } = listener.addr as Deno.NetAddr;
  let open = true;
  const accepting = (async () => {
    while (open) await listener.accept().then((conn) => conn.handshake().catch(() => {}).finally(() => conn.close()), () => {});
  })();
  const connect = async (caCerts: string[]) => {
    using conn = await Deno.connectTls({ hostname: "localhost", port, caCerts });
    await conn.handshake();
    return "ok";
  };
  const shape = (caCerts: string[]) => connect(caCerts).catch((e) => `${e.name}: ${e.message}`);
  assertEquals([await shape([CERT + CA]), await shape(["", CA]), await shape(["no certificate", CA])], ["ok", "ok", "ok"]);
  assertEquals(await shape([CA + CA.slice(0, 200)]), `InvalidData: Unable to add pem file to certificate store: ${missingEnd}`);
  const unknown = "InvalidData: invalid peer certificate: UnknownIssuer";
  assertEquals([await shape([]), await shape([""]), await shape([`\ufeff${CA}`])], [unknown, unknown, unknown]);
  open = false;
  listener.close();
  await accepting;
});

Deno.test({ name: "realPath resolves a Unix socket path", ignore: !unix }, async () => {
  // Bun's realpath on macOS opens the file, which a socket refuses.
  const dir = Deno.realPathSync(await Deno.makeTempDir({ prefix: "buno_sock_" }));
  const path = `${dir}/s.sock`;
  const listener = Deno.listen({ transport: "unix", path });
  try {
    assertStrictEquals(Deno.realPathSync(path), path);
    assertStrictEquals(await Deno.realPath(path), path);
    // Through symlinks to the socket too (macOS's /var/run/docker.sock is one).
    Deno.mkdirSync(`${dir}/sub`);
    Deno.symlinkSync(path, `${dir}/absolute.sock`);
    Deno.symlinkSync("../absolute.sock", `${dir}/sub/relative.sock`);
    assertStrictEquals(Deno.realPathSync(`${dir}/absolute.sock`), path);
    assertStrictEquals(await Deno.realPath(`${dir}/sub/relative.sock`), path);
  } finally {
    listener.close();
    await Deno.remove(dir, { recursive: true });
  }
});
