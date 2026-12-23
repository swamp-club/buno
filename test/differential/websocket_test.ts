// Deno.upgradeWebSocket on Deno.serve, and the WebSocket client options
// (headers, protocols, client) on both runtimes.

import { assert, assertEquals, assertStrictEquals, errorShape } from "./_assert.ts";
import { caCert, serverCert, serverKey } from "./_tls.ts";

type Handler = (req: Request) => Response | Promise<Response>;

function listen(handler: Handler, tls = false): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve({
    port: 0,
    hostname: "127.0.0.1",
    onListen() {},
    ...(tls ? { cert: serverCert, key: serverKey } : {}),
  }, handler) as Deno.HttpServer<Deno.NetAddr>;
}

function open(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(new Error(`websocket error: ${(e as ErrorEvent).message ?? e.type}`));
  });
}

function nextMessage(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) => {
    ws.addEventListener("message", (e) => resolve((e as MessageEvent).data), { once: true });
  });
}

function closed(ws: WebSocket): Promise<[number, string, boolean]> {
  return new Promise((resolve) => {
    ws.addEventListener("close", (e) => {
      const c = e as CloseEvent;
      resolve([c.code, c.reason, c.wasClean]);
    }, { once: true });
  });
}

/** An echo server whose sockets are recorded. */
function echoServer(opts: Deno.UpgradeWebSocketOptions = {}) {
  const sockets: WebSocket[] = [];
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req, opts);
    sockets.push(socket);
    socket.onmessage = (e) => {
      if (e.data === "close") socket.close(4001, "bye");
      else socket.send(e.data);
    };
    return response;
  });
  return { server, sockets, url: `ws://127.0.0.1:${server.addr.port}/` };
}

Deno.test("upgradeWebSocket validates headers synchronously", async () => {
  const errors: Record<string, [string, string]> = {};
  const server = listen((req) => {
    errors.plain = errorShape(() => Deno.upgradeWebSocket(req));
    const h = new Headers({ upgrade: "websocket" });
    errors.noConnection = errorShape(() => Deno.upgradeWebSocket(new Request(req.url, { headers: h })));
    h.set("connection", "keep-alive, Upgrade");
    errors.noKey = errorShape(() => Deno.upgradeWebSocket(new Request(req.url, { headers: h })));
    h.set("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
    errors.badProtocol = errorShape(() => Deno.upgradeWebSocket(new Request(req.url, { headers: h }), { protocol: "x" }));
    return new Response("plain");
  });
  try {
    assertStrictEquals(await (await fetch(`http://127.0.0.1:${server.addr.port}/`)).text(), "plain");
    assertEquals(errors, {
      plain: ["TypeError", "Invalid Header: 'upgrade' header must contain 'websocket'"],
      noConnection: ["TypeError", "Invalid Header: 'connection' header must contain 'Upgrade'"],
      noKey: ["TypeError", "Invalid Header: 'sec-websocket-key' header must be set"],
      badProtocol: ["TypeError", "Protocol 'x' not in the request's protocol list (non negotiable)"],
    });
  } finally {
    await server.shutdown();
  }
});

Deno.test("the upgrade response and the socket before open", async () => {
  let seen: Record<string, unknown> = {};
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    seen = {
      status: response.status,
      headers: [...response.headers.keys()],
      isResponse: response instanceof Response,
      nullBody: response.body === null,
      instanceOfWebSocket: socket instanceof WebSocket,
      state: [socket.readyState, socket.protocol, socket.extensions, socket.url, socket.binaryType, socket.bufferedAmount],
      constants: [socket.CONNECTING, socket.OPEN, socket.CLOSING, socket.CLOSED],
      send: errorShape(() => socket.send("early")),
      sendName: (() => {
        try {
          socket.send("x");
        } catch (e) {
          return (e as DOMException).name;
        }
      })(),
      longReason: errorShape(() => socket.close(1000, "x".repeat(124))),
    };
    socket.onmessage = () => socket.close();
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    await open(ws);
    const done = closed(ws);
    ws.send("go");
    await done;
    assertEquals(seen, {
      status: 101,
      headers: ["connection", "sec-websocket-accept", "upgrade"],
      isResponse: true,
      nullBody: true,
      instanceOfWebSocket: true,
      state: [0, "", "", "", "arraybuffer", 0],
      constants: [0, 1, 2, 3],
      send: ["DOMException", "'readyState' not OPEN"],
      sendName: "InvalidStateError",
      longReason: ["DOMException", "The close reason may not be longer than 123 bytes"],
    });
  } finally {
    await server.shutdown();
  }
});

Deno.test("server close(): CLOSING until a later close event; queued sends go out first; later sends are dropped", async () => {
  const seen: unknown[] = [];
  let serverClosed!: Promise<void>;
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    serverClosed = new Promise((resolve) => {
      socket.onclose = () => {
        seen.push(["close event", socket.readyState]);
        // Neither throws on a closed socket.
        socket.send("after closed");
        socket.close();
        resolve();
      };
    });
    socket.onopen = () => {
      socket.send("s1");
      // The Blob is read asynchronously; it and the sends behind it precede the Close frame.
      socket.send(new Blob(["blob"]));
      socket.send(new Uint8Array([1, 2]));
      socket.send("s2");
      socket.close(1000, "done");
      seen.push(["after close()", socket.readyState]);
      socket.send("dropped");
      queueMicrotask(() => seen.push(["microtask", socket.readyState]));
    };
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    ws.binaryType = "arraybuffer";
    const messages: unknown[] = [];
    ws.onmessage = (e) => messages.push(typeof e.data === "string" ? e.data : [...new Uint8Array(e.data as ArrayBuffer)]);
    assertEquals(await closed(ws), [1000, "done", true]);
    await serverClosed;
    assertEquals(messages, ["s1", [98, 108, 111, 98], [1, 2], "s2"]);
    assertEquals(seen, [["after close()", 2], ["microtask", 2], ["close event", 3]]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("text and binary echo; server-initiated close code", async () => {
  const { server, sockets, url } = echoServer();
  try {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    await open(ws);
    ws.send("hello");
    assertStrictEquals(await nextMessage(ws), "hello");
    ws.send(new Uint8Array([1, 2, 3]));
    const bin = await nextMessage(ws);
    assert(bin instanceof ArrayBuffer);
    assertEquals([...new Uint8Array(bin as ArrayBuffer)], [1, 2, 3]);
    ws.send(new Blob([new Uint8Array([4, 5])]));
    assertEquals([...new Uint8Array(await nextMessage(ws) as ArrayBuffer)], [4, 5]);
    const serverSide = sockets[0];
    assertStrictEquals(serverSide.readyState, WebSocket.OPEN);
    assertEquals([serverSide.protocol, serverSide.url, serverSide.extensions], ["", "", ""]);
    const serverClosed = closed(serverSide);
    const clientClosed = closed(ws);
    ws.send("close");
    assertEquals(await clientClosed, [4001, "bye", true]);
    assertEquals(await serverClosed, [4001, "bye", true]);
    assertStrictEquals(serverSide.readyState, WebSocket.CLOSED);
  } finally {
    await server.shutdown();
  }
});

Deno.test("server receives binary as ArrayBuffer by default, Blob when asked", async () => {
  const received: unknown[] = [];
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = async (e) => {
      if (e.data instanceof Blob) {
        received.push(["blob", [...new Uint8Array(await e.data.arrayBuffer())]]);
        socket.close();
      } else {
        received.push([e.data instanceof ArrayBuffer ? "arraybuffer" : typeof e.data, [...new Uint8Array(e.data)]]);
        socket.binaryType = "blob";
        socket.send("again");
      }
    };
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    await open(ws);
    const done = closed(ws);
    ws.onmessage = () => ws.send(new Uint8Array([7]));
    ws.send(new Uint8Array([9, 8]));
    await done;
    assertEquals(received, [["arraybuffer", [9, 8]], ["blob", [7]]]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("client-initiated close reaches the server with its code", async () => {
  const { server, sockets, url } = echoServer();
  try {
    const ws = new WebSocket(url);
    await open(ws);
    const serverClosed = closed(sockets[0]);
    ws.close(4002, "client bye");
    assertEquals(await serverClosed, [4002, "client bye", true]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("upgrade after await, listeners and WeakMap keys before returning the response", async () => {
  const meta = new WeakMap<WebSocket, string>();
  const events: string[] = [];
  const server = listen(async (req) => {
    await new Promise((r) => setTimeout(r, 20));
    const { socket, response } = Deno.upgradeWebSocket(req);
    meta.set(socket, "tagged");
    socket.addEventListener("open", function (this: WebSocket) {
      events.push(`open:${meta.get(socket)}:${this === socket}`);
      socket.send("welcome");
    });
    socket.addEventListener("close", () => events.push(`close:${meta.get(socket)}`));
    await new Promise((r) => setTimeout(r, 20));
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    assertStrictEquals(await nextMessage(ws), "welcome");
    const done = closed(ws);
    ws.close();
    await done;
    await new Promise((r) => setTimeout(r, 50));
    assertEquals(events, ["open:tagged:true", "close:tagged"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("messages sent before the handler returns arrive after open", async () => {
  const events: string[] = [];
  const server = listen(async (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => events.push("open");
    socket.onmessage = (e) => {
      events.push(`message:${e.data}`);
      socket.close();
    };
    await new Promise((r) => setTimeout(r, 100));
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    await open(ws);
    const done = closed(ws);
    ws.send("first");
    await done;
    assertEquals(events, ["open", "message:first"]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("subprotocol: selected when given, none by default", async () => {
  const chosen = echoServer({ protocol: "b" });
  const plain = echoServer();
  try {
    const a = new WebSocket(chosen.url, ["a", "b"]);
    await open(a);
    assertStrictEquals(a.protocol, "b");
    const aClosed = closed(a);
    a.close();
    await aClosed;
    const b = new WebSocket(plain.url);
    await open(b);
    assertStrictEquals(b.protocol, "");
    const bClosed = closed(b);
    b.close();
    await bClosed;
  } finally {
    await chosen.server.shutdown();
    await plain.server.shutdown();
  }
});

Deno.test("a 60 MB message passes (Deno's limit is 64 MiB)", async () => {
  const sizes: number[] = [];
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (e) => {
      sizes.push((e.data as ArrayBuffer).byteLength);
      socket.close();
    };
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`);
    await open(ws);
    const done = closed(ws);
    ws.send(new Uint8Array(60 * 1024 * 1024));
    await done;
    assertEquals(sizes, [60 * 1024 * 1024]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("WebSocket client options: headers reach the server", async () => {
  let header: string | null = null;
  const server = listen((req) => {
    header = req.headers.get("x-buno");
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => socket.close();
    return response;
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`, { headers: { "x-buno": "yes" } });
    await closed(ws);
    assertStrictEquals(header, "yes");
  } finally {
    await server.shutdown();
  }
});

Deno.test("WebSocket: null in place of the options is none", async () => {
  const { server, url } = echoServer();
  try {
    const ws = new WebSocket(url, null as unknown as string[]);
    await open(ws);
    assertStrictEquals(ws.protocol, "");
    const end = closed(ws);
    ws.close();
    await end;
  } finally {
    await server.shutdown();
  }
});

Deno.test("WebSocket client options: protocols in the options object", async () => {
  const { server, url } = echoServer({ protocol: "two" });
  try {
    const ws = new WebSocket(url, { protocols: ["one", "two"] });
    await open(ws);
    assertStrictEquals(ws.protocol, "two");
    const done = closed(ws);
    ws.close();
    await done;
  } finally {
    await server.shutdown();
  }
});

Deno.test("wss with a custom-CA client", async () => {
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (e) => socket.send(`tls:${e.data}`);
    return response;
  }, true);
  const client = Deno.createHttpClient({ caCerts: [caCert] });
  try {
    const ws = new WebSocket(`wss://localhost:${server.addr.port}/`, { client });
    await open(ws);
    ws.send("x");
    assertStrictEquals(await nextMessage(ws), "tls:x");
    const done = closed(ws);
    ws.close();
    await done;
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("WebSocket through a direct-TCP client keeps the original Host", async () => {
  let seen: [string | null, string] | undefined;
  const server = listen((req) => {
    seen = [req.headers.get("host"), req.url];
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => socket.send("direct");
    return response;
  });
  const client = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port } });
  try {
    const ws = new WebSocket("ws://swamp.example:9999/feed?x=1", { client });
    assertStrictEquals(await nextMessage(ws), "direct");
    const done = closed(ws);
    ws.close();
    await done;
    assertEquals(seen, ["swamp.example:9999", "http://swamp.example:9999/feed?x=1"]);
  } finally {
    client.close();
    await server.shutdown();
  }
});

Deno.test("idleTimeout: an unanswered ping closes with 1001", async () => {
  // A raw TCP client completes the handshake and then never answers pings.
  const events: unknown[] = [];
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const server = listen((req) => {
    const { socket, response } = Deno.upgradeWebSocket(req, { idleTimeout: 1 });
    socket.onerror = (e) => events.push(["error", (e as ErrorEvent).message]);
    socket.onclose = (e) => {
      events.push(["close", e.code, e.reason, e.wasClean]);
      resolve();
    };
    return response;
  });
  const conn = await Deno.connect({ hostname: "127.0.0.1", port: server.addr.port });
  try {
    await conn.write(new TextEncoder().encode(
      "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    ));
    const reading = (async () => {
      const buf = new Uint8Array(1024);
      try {
        while ((await conn.read(buf)) !== null) { /* ignore pings */ }
      } catch { /* closed */ }
    })();
    await done;
    assertEquals(events, [
      ["error", "No response from ping frame."],
      ["close", 1001, "No response from ping frame.", false],
    ]);
    conn.close();
    await reading;
  } finally {
    await server.shutdown();
  }
});
