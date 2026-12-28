// The errors of a failed fetch() or WebSocket connection (agenda item 92).
// Expected values are Deno 2.9.9 behavior; where Bun cannot tell what Deno
// reports (see src/http/network_errors.ts), only the shared part is checked.

import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { assert, assertEquals, assertStrictEquals } from "./_assert.ts";
import { serverCert, serverKey } from "./_tls.ts";

const unix = Deno.build.os !== "windows";
const linux = Deno.build.os === "linux";
const LOCAL = "127.0.0.1";

/** A port nothing listens on. */
function closedPort(): number {
  const l = Deno.listen({ hostname: LOCAL, port: 0 });
  const { port } = l.addr as Deno.NetAddr;
  l.close();
  return port;
}

interface RawServer {
  port: number;
  [Symbol.dispose](): void;
}

/** Accepts connections and, unless `reply` is undefined, reads a request, writes `reply` and closes. */
function rawServer(reply?: string | Uint8Array): RawServer {
  const listener = Deno.listen({ hostname: LOCAL, port: 0 });
  const open = new Set<Deno.Conn>();
  (async () => {
    for await (const conn of listener) {
      open.add(conn);
      if (reply === undefined) continue;
      (async () => {
        await conn.read(new Uint8Array(4096));
        let rest = typeof reply === "string" ? new TextEncoder().encode(reply) : reply;
        // One write takes only what fits in the socket's buffer.
        while (rest.length > 0) rest = rest.subarray(await conn.write(rest));
        open.delete(conn);
        conn.close();
      })().catch(() => {});
    }
  })().catch(() => {});
  return {
    port: (listener.addr as Deno.NetAddr).port,
    [Symbol.dispose]() {
      listener.close();
      for (const conn of open) {
        try {
          conn.close();
        } catch {
          // Already closed.
        }
      }
    },
  };
}

function redirectTo(location: string): RawServer {
  return rawServer(`HTTP/1.1 302 Found\r\nlocation: ${location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
}

/** A TLS server whose certificate no default root signed. */
function untrustedServer(): RawServer {
  const listener = Deno.listenTls({ hostname: LOCAL, port: 0, cert: serverCert, key: serverKey });
  let closed = false;
  (async () => {
    while (!closed) {
      try {
        const conn = await listener.accept();
        conn.handshake().catch(() => {}).finally(() => {
          try {
            conn.close();
          } catch {
            // Already closed.
          }
        });
      } catch {
        await new Promise((r) => setTimeout(r, 5));
      }
    }
  })();
  return {
    port: (listener.addr as Deno.NetAddr).port,
    [Symbol.dispose]() {
      closed = true;
      listener.close();
    },
  };
}

async function rejection(p: Promise<Response>): Promise<Error> {
  let res: Response;
  try {
    res = await p;
  } catch (err) {
    return err as Error;
  }
  await res.body?.cancel();
  throw new Error("expected a rejection");
}

/** Checks for Deno's `fetch failed` and returns the cause's message. */
async function fetchFailure(p: Promise<Response>): Promise<string> {
  const err = await rejection(p);
  assertStrictEquals(err.constructor, TypeError);
  assertEquals([err.name, err.message, "code" in err, Object.keys(err)], ["TypeError", "fetch failed", false, []]);
  const cause = err.cause as Error;
  assertStrictEquals(cause.constructor, Error);
  assertEquals(["code" in cause, cause.cause], [false, undefined]);
  return cause.message;
}

const refusedText = async (port: number): Promise<string> => {
  try {
    (await Deno.connect({ hostname: LOCAL, port })).close();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected the port to be closed");
};

Deno.test("fetch() to a closed port: fetch failed, caused by a tcp connect error", async () => {
  const port = closedPort();
  const refused = `client error (Connect): tcp connect error: ${await refusedText(port)}`;
  if (linux) assertEquals(refused, "client error (Connect): tcp connect error: Connection refused (os error 111)");
  const base = `http://${LOCAL}:${port}`;
  assertEquals(await fetchFailure(fetch(`${base}/a?b=1#h`)), `error sending request for url (${base}/a?b=1): ${refused}`);
  assertEquals(await fetchFailure(fetch(new URL(base))), `error sending request for url (${base}/): ${refused}`);
  const changed = new URL(`${base}/before`);
  const pending = fetchFailure(fetch(changed));
  changed.pathname = "/after";
  assertEquals(await pending, `error sending request for url (${base}/before): ${refused}`);
  assertEquals(await fetchFailure(fetch(`http://u:p@${LOCAL}:${port}/`)), `error sending request for url (${base}/): ${refused}`);
  assertEquals(
    await fetchFailure(fetch(new Request(`${base}/r`, { method: "POST", body: "x" }))),
    `error sending request for url (${base}/r): ${refused}`,
  );
  assertEquals(
    await fetchFailure(fetch(`https://${LOCAL}:${port}/`)),
    `error sending request for url (https://${LOCAL}:${port}/): ${refused}`,
  );
});

Deno.test("fetch() with a client to a closed port names the requested URL", async () => {
  const port = closedPort();
  const refused = `client error (Connect): tcp connect error: ${await refusedText(port)}`;
  using plain = Deno.createHttpClient({});
  using direct = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: LOCAL, port } });
  using proxy = Deno.createHttpClient({ proxy: { url: `http://${LOCAL}:${port}` } });
  const url = `http://${LOCAL}:${port}/`;
  assertEquals(await fetchFailure(fetch(url, { client: plain })), `error sending request for url (${url}): ${refused}`);
  for (const [client, target] of [[direct, "http://h.test/x"], [direct, "https://h.test/x"], [proxy, "http://h.test/x"]] as const) {
    assertEquals(await fetchFailure(fetch(target, { client })), `error sending request for url (${target}): ${refused}`);
  }
});

Deno.test({ name: "fetch() over a missing Unix socket", ignore: !unix }, async () => {
  using client = Deno.createHttpClient({ proxy: { transport: "unix", path: "/nope/buno.sock" } });
  assertEquals(
    await fetchFailure(fetch("http://h.test/x", { client })),
    "error sending request for url (http://h.test/x): client error (Connect): No such file or directory (os error 2)",
  );
});

Deno.test({ name: "fetch() over an unusable Unix socket path", ignore: !unix }, async () => {
  const file = await Deno.makeTempFile();
  try {
    for (const [path, text] of [
      [`${file}/s`, "Not a directory (os error 20)"],
      [`/tmp/${"a".repeat(200)}`, "path must be shorter than SUN_LEN"],
    ] as const) {
      using client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
      assertEquals(
        await fetchFailure(fetch("http://h.test/x", { client })),
        `error sending request for url (http://h.test/x): client error (Connect): ${text}`,
      );
    }
  } finally {
    await Deno.remove(file);
  }
});

Deno.test({ name: "fetch() over a Unix socket nothing listens on", ignore: !unix }, async () => {
  const dir = await Deno.makeTempDir();
  try {
    // A regular file: connecting to it is refused, as to a stale socket.
    await Deno.writeTextFile(`${dir}/s`, "");
    using client = Deno.createHttpClient({ proxy: { transport: "unix", path: `${dir}/s` } });
    const message = await fetchFailure(fetch("http://h.test/x", { client }));
    assert(!message.includes("tcp connect error"), message);
    if (linux) assertEquals(message, "error sending request for url (http://h.test/x): client error (Connect): Connection refused (os error 111)");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fetch() of a malformed response through a direct TCP client", async () => {
  for (const [reply, text] of [
    ["garbage\r\n\r\n", "invalid HTTP version parsed"],
    ["HTTP/1.1 abc OK\r\n\r\n", "invalid HTTP status-code parsed"],
    ["HTTP/1.1 200 OK\r\nfoo bar\r\n\r\n", "invalid HTTP header parsed"],
    ["HTTP/1.1 200 OK\r\ncontent-length: x\r\n\r\n", "invalid content-length parsed"],
  ] as const) {
    using server = rawServer(reply);
    using client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: LOCAL, port: server.port } });
    const message = await fetchFailure(fetch("https://h.test/x", { client }));
    assert(message.endsWith(`client error (SendRequest): ${text}`), message);
  }
});

Deno.test("fetch() of a name that does not resolve: a dns error", async () => {
  for (const url of ["http://nope.invalid/x", "https://nope.invalid/x"]) {
    const message = await fetchFailure(fetch(url));
    const prefix = `error sending request for url (${url}): client error (Connect): dns error: `;
    assert(message.startsWith(prefix), message);
  }
});

Deno.test("fetch() TLS failures", async () => {
  using untrusted = untrustedServer();
  using plaintext = rawServer("garbage\r\n\r\n");
  const at = (s: RawServer) => `https://${LOCAL}:${s.port}/`;
  for (const method of ["GET", "LIST"]) {
    assertEquals(
      await fetchFailure(fetch(at(untrusted), { method })),
      `error sending request for url (${at(untrusted)}): client error (Connect): invalid peer certificate: UnknownIssuer`,
    );
    assertEquals(
      await fetchFailure(fetch(at(plaintext), { method })),
      `error sending request for url (${at(plaintext)}): client error (Connect): received corrupt message of type InvalidContentType`,
    );
  }
  // Bun names no alert for a method of its own.
  using alert = rawServer(new Uint8Array([0x15, 3, 3, 0, 2, 2, 40]));
  const message = await fetchFailure(fetch(at(alert), { method: "LIST" }));
  assert(message.endsWith("client error (Connect): received fatal alert: HandshakeFailure"), message);
});

Deno.test("fetch() when the server closes without a response", async () => {
  using server = rawServer("");
  const message = await fetchFailure(fetch(`http://${LOCAL}:${server.port}/`));
  assert(message.startsWith("error sending request "), message);
  assert(message.endsWith("client error (SendRequest): connection closed before message completed"), message);
});

Deno.test("fetch() redirect errors have no cause", async () => {
  using loop = redirectTo("/");
  using toFtp = redirectTo("ftp://x/");
  const cases: [number, RequestInit, string][] = [
    [loop.port, {}, "Fetch failed: Maximum number of redirects (20) reached"],
    [loop.port, { redirect: "error" }, "Fetch failed: Encountered redirect while redirect mode is set to 'error'"],
    [toFtp.port, {}, "Fetch failed: Can not redirect to a non HTTP(s) url"],
  ];
  for (const [port, init, message] of cases) {
    using direct = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: LOCAL, port } });
    for (const client of [undefined, direct]) {
      const err = await rejection(fetch(`http://${LOCAL}:${port}/`, { ...init, ...(client ? { client } : {}) }));
      assertEquals([err.constructor.name, err.message, "code" in err, err.cause], ["TypeError", message, false, undefined]);
    }
  }
});

Deno.test("fetch() of a redirect to an invalid URL is not a connect error", async () => {
  using server = redirectTo("http://[bad");
  const err = await rejection(fetch(`http://${LOCAL}:${server.port}/`));
  assertEquals([err.constructor.name, "code" in err, err.cause], ["TypeError", false, undefined]);
  assert(/invalid url/i.test(err.message), err.message);
});

Deno.test("fetch() of a malformed response", async () => {
  for (const [reply, text] of [
    ["HTTX/1.1 200 OK\r\n\r\n", "invalid HTTP version parsed"],
    ["HTTP/1.1 200 OK\r\ncontent-length: x\r\n\r\n", "invalid content-length parsed"],
    [`HTTP/1.1 200 OK\r\nx: ${"a".repeat(5_000_000)}\r\n\r\n`, "message head is too large"],
  ] as const) {
    using server = rawServer(reply);
    const message = await fetchFailure(fetch(`http://${LOCAL}:${server.port}/`));
    assert(message.endsWith(`client error (SendRequest): ${text}`), message);
  }
});

Deno.test("an HTTP proxy that refuses the tunnel", async () => {
  for (const [status, text] of [[407, "proxy authentication required"], [502, "unsuccessful tunnel"]] as const) {
    using server = rawServer(`HTTP/1.1 ${status} No\r\ncontent-length: 0\r\n\r\n`);
    using client = Deno.createHttpClient({ proxy: { url: `http://${LOCAL}:${server.port}` } });
    assertEquals(
      await fetchFailure(fetch("https://h.test/x", { client })),
      `error sending request for url (https://h.test/x): client error (Connect): ${text}`,
    );
    const message = await new Promise((resolve) => {
      const ws = new WebSocket("ws://h.test/", { client });
      ws.onerror = (e) => resolve((e as ErrorEvent).message);
    });
    assertEquals(message, `NetworkError: failed to connect to WebSocket: Invalid status code: ${status}`);
  }
});

Deno.test("fetch() of a blob: URL that was revoked", async () => {
  const url = URL.createObjectURL(new Blob(["x"]));
  assertStrictEquals(await (await fetch(url)).text(), "x");
  URL.revokeObjectURL(url);
  const err = await rejection(fetch(url));
  assertEquals([err.constructor.name, err.message, "code" in err], ["TypeError", "Blob for the given URL not found.", false]);
});

Deno.test("fetch() of a data: URL leaves its fragment out", async () => {
  for (const input of ["data:text/plain,a#b", new URL("data:text/plain,a#b"), new Request("data:text/plain,a#b")]) {
    const res = await fetch(input);
    assertEquals([res.url, await res.text()], ["data:text/plain,a", "a"]);
  }
});

Deno.test("fetch() leaves the fragment out of a response's url, and out of a blob: URL", async () => {
  const redirect = "HTTP/1.1 302 Found\r\nlocation: /b#new\r\ncontent-length: 0\r\n\r\n";
  for (const [reply, init] of [["HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n", {}], [redirect, { redirect: "manual" }]] as const) {
    using server = rawServer(reply);
    const base = `http://${LOCAL}:${server.port}`;
    for (const input of [`${base}/a#old`, new URL(`${base}/a#old`), new Request(`${base}/a#old`)]) {
      const res = await fetch(input, init);
      const copy = res.clone();
      assertEquals([res.url, copy.url], [`${base}/a`, `${base}/a`]);
      await Promise.all([res.text(), copy.text()]);
    }
  }
  const url = URL.createObjectURL(new Blob(["x"]));
  for (const input of [`${url}#f`, new Request(`${url}#f`)]) assertStrictEquals(await (await fetch(input)).text(), "x");
  URL.revokeObjectURL(url);
});

Deno.test("fetch() of a blob: URL is for GET only, and an aborted signal counts for blob: and data:", async () => {
  const url = URL.createObjectURL(new Blob(["x"]));
  for (const method of ["POST", "HEAD", "LIST"]) {
    const err = await rejection(fetch(url, { method }));
    assertEquals([err.constructor.name, err.message], ["TypeError", "Blob URL fetch only supports GET method"]);
  }
  const reason = new RangeError("mine");
  const signal = AbortSignal.abort(reason);
  for (const input of [url, "data:,x"]) {
    assertStrictEquals(await rejection(fetch(input, { signal })), reason);
    assertStrictEquals(await rejection(fetch(new Request(input, { signal }))), reason);
  }
  URL.revokeObjectURL(url);
});

Deno.test("fetch() of a malformed data: URL", async () => {
  for (const [url, message] of [["data:nocomma", "NoComma"], ["data:text/plain;base64,***", "InvalidBase64"]] as const) {
    const err = await rejection(fetch(url));
    // Deno adds what is wrong with the base64.
    assertEquals([err.constructor.name, err.message.replace(/\(.*/, "")], ["TypeError", message]);
  }
});

Deno.test("fetch() of an unsupported scheme or an unknown blob", async () => {
  using direct = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: LOCAL, port: closedPort() } });
  for (const [url, message] of [
    ["ftp://x/", "Url scheme 'ftp' not supported"],
    ["mailto:x@y", "Url scheme 'mailto' not supported"],
    ["blob:null/123", "Blob for the given URL not found."],
  ] as const) {
    for (const init of [{}, { client: direct }]) {
      const err = await rejection(fetch(url, init));
      assertEquals([err.constructor.name, err.message, "code" in err, err.cause], ["TypeError", message, false, undefined]);
    }
  }
});

Deno.test("fetch() of an address without a scheme sends nothing", async () => {
  // `localhost:` is the scheme; Bun would take these for `http://localhost:<port>/`.
  using server = rawServer("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
  using client = Deno.createHttpClient({});
  const url = `localhost:${server.port}/x`;
  for (const sent of [fetch(url), fetch(new URL(url)), fetch(url, { client }), fetch(new Request(url)), fetch(url, { method: "LIST" })]) {
    const err = await rejection(sent);
    assertEquals([err.constructor.name, err.message, err.cause], ["TypeError", "Url scheme 'localhost' not supported", undefined]);
  }
});

Deno.test("fetch() of a file: URL: GET only, and an error for what cannot be read", async () => {
  const dir = await Deno.makeTempDir({ prefix: "buno_file_" });
  try {
    await Deno.writeTextFile(`${dir}/a.txt`, "text");
    const base = `file://${unix ? "" : "/"}${dir.replaceAll("\\", "/")}`;
    const res = await fetch(`${base}/a.txt`);
    assertEquals([res.status, await res.text()], [200, "text"]);
    const missing = await rejection(fetch(`${base}/missing`));
    const text = unix ? "No such file or directory (os error 2)" : "The system cannot find the file specified. (os error 2)";
    assertEquals([missing.constructor.name, missing.message], ["TypeError", `Error fetching file '${base}/missing': ${text}`]);
    for (const method of ["POST", "HEAD", "LIST"]) {
      const err = await rejection(fetch(`${base}/a.txt`, { method }));
      assertEquals([err.constructor.name, err.message], ["TypeError", `Fetching files only supports the GET method: received ${method}`]);
    }
    const reason = new RangeError("mine");
    assertStrictEquals(await rejection(fetch(`${base}/a.txt`, { signal: AbortSignal.abort(reason) })), reason);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("fetch() keeps the reason of an aborted signal, whatever it looks like", async () => {
  using silent = rawServer();
  const url = `http://${LOCAL}:${silent.port}/`;
  const reason = Object.assign(new TypeError("mine"), { code: "ECONNREFUSED", errno: 1 });
  assertStrictEquals(await rejection(fetch(url, { signal: AbortSignal.abort(reason) })), reason);
  assertStrictEquals(await rejection(fetch(new Request(url, { signal: AbortSignal.abort(reason) }))), reason);
  const controller = new AbortController();
  const pending = rejection(fetch(url, { signal: controller.signal }));
  setTimeout(() => controller.abort(reason), 50);
  assertStrictEquals(await pending, reason);
});

interface WsFailure {
  events: string[];
  message: string;
  error: Error & { code?: unknown };
  close: [number, string, boolean];
}

/** Connects to `url`, which must fail, and reports what every kind of listener saw. */
function wsFailure(url: string, use: (ws: WebSocket) => void = () => {}): Promise<WsFailure> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: string[] = [];
    let seen: ErrorEvent | undefined;
    ws.addEventListener("error", (e) => events.push(`listener ${(e as ErrorEvent).message}`));
    // In Bun this one runs before the others.
    ws.addEventListener("error", (e) => events.push(`capture ${(e as ErrorEvent).message}`), { capture: true });
    ws.addEventListener("close", (e) => events.push(`capture ${e.code}`), { capture: true });
    ws.onerror = (e) => {
      seen = e as ErrorEvent;
      events.push(`onerror ${seen.message}`);
    };
    ws.onopen = () => reject(new Error("expected the connection to fail"));
    ws.onclose = (e) => {
      if (!seen) return reject(new Error("no error event"));
      resolve({ events, message: seen.message, error: seen.error, close: [e.code, e.reason, e.wasClean] });
    };
    use(ws);
  });
}

async function assertNetworkError(url: string, detail: string): Promise<void> {
  const { events, message, error, close } = await wsFailure(url);
  assertEquals(message, `NetworkError: failed to connect to WebSocket: ${detail}`, url);
  assertEquals(events.toSorted(), [`capture ${message}`, `listener ${message}`, `onerror ${message}`, "capture 0"].toSorted());
  assert(error instanceof DOMException, "a DOMException");
  assertEquals([error.name, error.message, error.code], ["NetworkError", `failed to connect to WebSocket: ${detail}`, 19]);
  assertEquals(close, [0, "", false]);
}

Deno.test("WebSocket connect failures: a NetworkError and close code 0", async () => {
  const port = closedPort();
  await assertNetworkError(`ws://${LOCAL}:${port}/ws`, "tcp connect error");
  await assertNetworkError(`wss://${LOCAL}:${port}/ws`, "tcp connect error");
  await assertNetworkError("ws://nope.invalid/ws", "dns error");
});

Deno.test("WebSocket handshake failures", async () => {
  using unavailable = rawServer("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
  using redirect = redirectTo("/");
  using closes = rawServer("");
  using garbage = rawServer("garbage\r\n\r\n");
  using untrusted = untrustedServer();
  await assertNetworkError(`ws://${LOCAL}:${unavailable.port}/`, "Invalid status code: 503");
  await assertNetworkError(`ws://${LOCAL}:${redirect.port}/`, "Invalid status code: 302");
  await assertNetworkError(`ws://${LOCAL}:${closes.port}/`, "connection closed before message completed");
  await assertNetworkError(`ws://${LOCAL}:${garbage.port}/`, "invalid HTTP version parsed");
  await assertNetworkError(`wss://${LOCAL}:${garbage.port}/`, "received corrupt message of type InvalidContentType");
  await assertNetworkError(`wss://${LOCAL}:${untrusted.port}/`, "invalid peer certificate: UnknownIssuer");
});

Deno.test("WebSocket TLS alerts are named", async () => {
  for (const [alert, name] of [[40, "HandshakeFailure"], [48, "UnknownCA"], [70, "ProtocolVersion"], [112, "UnrecognisedName"]] as const) {
    using server = rawServer(new Uint8Array([0x15, 3, 3, 0, 2, 2, alert]));
    await assertNetworkError(`wss://${LOCAL}:${server.port}/`, `received fatal alert: ${name}`);
  }
});

Deno.test("events dispatched on a connecting WebSocket are left alone", async () => {
  using silent = rawServer();
  const ws = new WebSocket(`ws://${LOCAL}:${silent.port}/`);
  const seen: unknown[] = [];
  ws.onerror = (e) => seen.push((e as ErrorEvent).message);
  ws.onclose = (e) => seen.push(e.code);
  ws.dispatchEvent(new Event("error"));
  ws.dispatchEvent(new CloseEvent("close", { code: 3000 }));
  assertEquals(seen, [undefined, 3000]);
  const closed = new Promise((resolve) => ws.addEventListener("close", resolve));
  ws.close();
  await closed;
  assertEquals(seen.slice(2), ["Interrupted: operation canceled", 0]);
});

Deno.test("WebSocket closed while connecting: Interrupted and close code 0", async () => {
  using silent = rawServer();
  const { message, error, close } = await wsFailure(`ws://${LOCAL}:${silent.port}/`, (ws) => setTimeout(() => ws.close(), 50));
  assertEquals(message, "Interrupted: operation canceled");
  assert(error instanceof Deno.errors.Interrupted, "Interrupted");
  assertEquals([error.message, error.code, close], ["operation canceled", "EINTR", [0, "", false]]);
});

/** A WebSocket server that does `then` to its connections, 20 ms after they opened, or as soon as it is sent something. */
async function dropServer(then: (socket: Socket) => void, onData = false): Promise<RawServer> {
  const server = createServer((socket) => {
    let open = false;
    socket.on("error", () => {});
    socket.on("data", (data) => {
      if (open) return onData ? then(socket) : undefined;
      open = true;
      const key = /sec-websocket-key: (.*)\r/i.exec(String(data))![1];
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
      if (!onData) setTimeout(() => then(socket), 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, LOCAL, r));
  return { port: (server.address() as { port: number }).port, [Symbol.dispose]: () => void server.close() };
}

/** What a WebSocket to `server` reports, up to its close. */
function wsEvents(server: RawServer, onOpen: (ws: WebSocket) => void = () => {}): Promise<unknown[]> {
  return new Promise((resolve) => {
    const seen: unknown[] = [];
    const ws = new WebSocket(`ws://${LOCAL}:${server.port}/`);
    ws.onopen = () => {
      seen.push("open");
      onOpen(ws);
    };
    ws.onmessage = (e) => seen.push(e.data);
    ws.addEventListener("error", (e) => seen.push(["error", ws.readyState, (e as ErrorEvent).message, (e as ErrorEvent).error?.message]));
    ws.onclose = (e) => resolve([...seen, [e.code, e.reason, e.wasClean]]);
  });
}

Deno.test("a WebSocket whose connection drops after it opened: an error event and close code 0", async () => {
  using ends = await dropServer((socket) => void socket.end());
  using sends = await dropServer((socket) => void socket.end(new Uint8Array([0x81, 2, 104, 105])));
  const dropped = [["error", 3, "Unexpected EOF", "Unexpected EOF"], [0, "", false]];
  assertEquals(await wsEvents(ends), ["open", ...dropped]);
  assertEquals(await wsEvents(sends), ["open", "hi", ...dropped]);
  // Bun tells a reset from an end no more than it tells of either.
  using resets = await dropServer((socket) => void socket.resetAndDestroy());
  const reset = await wsEvents(resets);
  assertEquals([reset.length, (reset[1] as unknown[]).slice(0, 2), reset[2]], [3, ["error", 3], [0, "", false]]);
});

Deno.test("a WebSocket closed by us, whose server drops the connection instead of answering", async () => {
  using server = await dropServer((socket) => void socket.end(), true);
  assertEquals(await wsEvents(server, (ws) => ws.close(3001, "why")), ["open", [1005, "", true]]);
  assertEquals(await wsEvents(server, (ws) => ws.close()), ["open", [1005, "", true]]);
});

Deno.test("a WebSocket that opened keeps its close code", async () => {
  const server = Deno.serve({ port: 0, hostname: LOCAL, onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => socket.close(4001, "bye");
    return response;
  });
  const { port } = server.addr as Deno.NetAddr;
  const ws = new WebSocket(`ws://${LOCAL}:${port}/`);
  const close = await new Promise<CloseEvent>((resolve) => (ws.onclose = resolve));
  assertEquals([close.code, close.reason, close.wasClean], [4001, "bye", true]);
  await server.shutdown();
});
