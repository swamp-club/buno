// How buno carries a method Bun does not know (src/http/methods.ts): the
// token that hands it to a server of this process, and node:http otherwise.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDenoGlobal } from "../../src/index.ts";
import { localServerAddress } from "../../src/http/methods.ts";

installDenoGlobal();
const dir = mkdtempSync(join(tmpdir(), "buno-methods-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Seen = { method: string; headers: Record<string, string> };

describe("custom request methods", () => {
  test("a forged method header is left alone, and the real one is removed", async () => {
    const seen: Seen[] = [];
    await using server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
      seen.push({ method: req.method, headers: Object.fromEntries(req.headers) });
      return new Response();
    });
    const base = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}/`;
    await fetch(base, { method: "LIST" });
    await fetch(base, { method: "REPORT", headers: { "x-buno-method": "guess LIST" } });
    expect(seen.map((s) => [s.method, s.headers["x-buno-method"]])).toEqual([["LIST", undefined], ["REPORT", "guess LIST"]]);
  });

  test("the token is sent to no other server, also after a redirect", async () => {
    const raw: string[] = [];
    // Not a server buno knows; answers whatever it is sent.
    using other = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          raw.push(data.toString());
          socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        },
      },
    });
    const target = `http://127.0.0.1:${other.port}/x`;
    await fetch(target, { method: "LIST" });
    await using server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, () =>
      new Response(null, { status: 307, headers: { location: target } }));
    await fetch(`http://127.0.0.1:${(server.addr as Deno.NetAddr).port}/`, { method: "LIST" });
    expect(raw.map((r) => r.split("\r\n")[0])).toEqual(["LIST /x HTTP/1.1", "LIST /x HTTP/1.1"]);
    expect(raw.join("").toLowerCase()).not.toContain("x-buno");
  });

  test("the token goes to no other server that has the port on another address of localhost", async () => {
    const { caCert, serverCert, serverKey } = await import("../differential/_tls.ts");
    using client = Deno.createHttpClient({ caCerts: [caCert] });
    for (const tls of [undefined, { cert: serverCert, key: serverKey }]) {
      await using server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {}, ...tls } as Deno.ServeTcpOptions, (req) => new Response(req.method));
      const { port } = server.addr as Deno.NetAddr;
      const raw: string[] = [];
      let other: Bun.TCPSocketListener;
      try {
        // As another process could: buno does not know it.
        other = Bun.listen({ hostname: "::1", port, tls, socket: { data: (_socket, data) => void raw.push(data.toString()) } });
      } catch {
        continue; // No IPv6 here.
      }
      const url = `${tls ? "https" : "http"}://localhost:${port}/`;
      try {
        for (const init of [{ client }, tls ? { tls: { ca: caCert } } : {}]) {
          const res = await fetch(url, { method: "LIST", signal: AbortSignal.timeout(3000), ...init } as RequestInit);
          expect(await res.text()).toBe("LIST");
        }
        expect(raw).toEqual([]);
      } finally {
        other.stop(true);
      }
    }
  });

  test.skipIf(process.platform === "win32")("https through a Unix socket: the certificate must name the URL's host", async () => {
    // The certificate is for localhost, 127.0.0.1 and ::1.
    const { caCert, serverCert, serverKey } = await import("../differential/_tls.ts");
    const unix = join(dir, "tls.sock");
    using _listener = Bun.listen({
      unix,
      tls: { cert: serverCert, key: serverKey },
      socket: { data: (socket) => void socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n") },
    });
    const status = (url: string, method: string) =>
      fetch(url, { method, unix, tls: { ca: caCert } } as RequestInit).then((res) => res.status, (err: Error) => String(err.cause));
    for (const host of ["192.0.2.7", "other.example"]) {
      const refused = await status(`https://${host}/`, "GET");
      expect(refused).toContain(`certificate not valid for name "${host}"`);
      expect(await status(`https://${host}/`, "LIST")).toBe(refused);
    }
    for (const method of ["GET", "LIST"]) expect(await status("https://127.0.0.1/", method)).toBe(200);
  });

  test("the connection of a response nobody can read any more is closed", async () => {
    let open = 0;
    using listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: () => void open++,
        close: () => void open--,
        data: (socket) => void socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n"),
      },
    });
    const get = async () => (await fetch(`http://127.0.0.1:${listener.port}/`, { method: "LIST" })).status;
    for (let i = 0; i < 40; i++) expect(await get()).toBe(200);
    for (let i = 0; i < 100 && open > 5; i++) {
      Bun.gc(true);
      await Bun.sleep(5);
    }
    expect(open).toBeLessThanOrEqual(5);
  });

  test("a server is forgotten once it shuts down", async () => {
    const server = Deno.serve({ port: 0, hostname: "0.0.0.0", onListen() {} }, () => new Response());
    const { port } = server.addr as Deno.NetAddr;
    expect([localServerAddress("localhost", port, false), localServerAddress("127.0.0.2", port, false)]).toEqual(["127.0.0.1", "127.0.0.2"]);
    expect([localServerAddress("example.com", port, false), localServerAddress("127.0.0.1", port, true)]).toEqual([undefined, undefined]);
    await server.shutdown();
    expect(localServerAddress("localhost", port, false)).toBeUndefined();
  });

  test.skipIf(process.platform === "win32")("goes through a client's Unix socket", async () => {
    const path = join(dir, "s.sock");
    let line = "";
    using _listener = Bun.listen({
      unix: path,
      socket: {
        data(socket, data) {
          line = data.toString().split("\r\n")[0]!;
          socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
        },
      },
    });
    using client = Deno.createHttpClient({ proxy: { transport: "unix", path } });
    expect(await (await fetch("http://vault/v1", { client, method: "LIST" } as RequestInit)).text()).toBe("ok");
    expect(line).toBe("LIST /v1 HTTP/1.1");
  });

  test("a 101 response rejects instead of leaving fetch pending", async () => {
    using listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n");
        },
      },
    });
    const err = await fetch(`http://127.0.0.1:${listener.port}/`, { method: "LIST" }).catch((e) => e);
    expect([err.message, err.cause.message]).toEqual(["fetch failed", expect.stringContaining("unexpected 101 response")]);
  });

  test("a server of this process that NO_PROXY exempts by name is not reached through the proxy", async () => {
    const hits: string[] = [];
    const proxy = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end("proxy");
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const names = ["http_proxy", "HTTP_PROXY", "no_proxy", "NO_PROXY"] as const;
    const before = names.map((n) => process.env[n]);
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    names.forEach((n, i) => (process.env[n] = i < 2 ? url : "localhost"));
    try {
      await using server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => new Response(req.method));
      const target = `http://localhost:${(server.addr as Deno.NetAddr).port}/`;
      using client = Deno.createHttpClient({});
      expect(await (await fetch(target, { method: "LIST" })).text()).toBe("LIST");
      expect(await (await fetch(target, { method: "LIST", client } as RequestInit)).text()).toBe("LIST");
      expect(hits).toEqual([]);
    } finally {
      names.forEach((n, i) => {
        if (before[i] === undefined) delete process.env[n];
        else process.env[n] = before[i];
      });
      proxy.close();
    }
  });

  test("ALL_PROXY and networks in NO_PROXY count, as for GET", async () => {
    const answer = (text: string) => ({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket: Bun.Socket) {
          socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`);
        },
      },
    });
    using proxy = Bun.listen(answer("proxy"));
    using origin = Bun.listen(answer("direct"));
    const names = ["http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];
    const before = names.map((n) => process.env[n]);
    const reach = (method: string) =>
      fetch(`http://127.0.0.1:${origin.port}/`, { method }).then(
        (r) => r.text(),
        (e) => (e instanceof Deno.errors.NotSupported ? "proxy" : String(e)),
      );
    const url = `http://127.0.0.1:${proxy.port}`;
    const cases: [Record<string, string>, string][] = [
      [{ ALL_PROXY: url }, "proxy"],
      [{ all_proxy: url, HTTP_PROXY: "" }, "proxy"],
      [{ ALL_PROXY: "socks5://127.0.0.1:1" }, "direct"],
      [{ HTTP_PROXY: url, NO_PROXY: "10.0.0.0/8, 127.0.0.0/8" }, "direct"],
      [{ HTTP_PROXY: url, NO_PROXY: "10.0.0.0/8" }, "proxy"],
      [{ HTTP_PROXY: url, NO_PROXY: "0.0.1" }, "proxy"],
      [{ ALL_PROXY: url, NO_PROXY: "127.0.0.1." }, "direct"],
    ];
    const unproxied = (method: string) =>
      fetch(`http://127.0.0.1:${origin.port}/`, { method, proxy: false } as unknown as RequestInit).then((r) => r.text(), String);
    try {
      for (const [env, expected] of cases) {
        for (const n of names) delete process.env[n];
        Object.assign(process.env, env);
        expect([env, await reach("GET"), await reach("LIST")]).toEqual([env, expected, expected]);
        // Bun's `proxy: false` ignores the environment.
        expect([env, await unproxied("GET"), await unproxied("LIST")]).toEqual([env, "direct", "direct"]);
      }
    } finally {
      names.forEach((n, i) => {
        if (before[i] === undefined) delete process.env[n];
        else process.env[n] = before[i];
      });
    }
  });

  test("is refused through an HTTP proxy instead of going out as GET", async () => {
    const hits: string[] = [];
    const proxy = http.createServer((req, res) => {
      hits.push(req.method!);
      res.end();
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      using client = Deno.createHttpClient({ proxy: { url } });
      await expect(fetch("http://vault.invalid/", { client, method: "LIST" } as RequestInit)).rejects.toThrow(
        "fetch with the method 'LIST' through an HTTP proxy is not supported by buno",
      );
      expect(hits).toEqual([]);
      // Bun knows PATCH, which it sends for any spelling.
      expect((await fetch("http://vault.invalid/", { client, method: "patch", body: "b" } as RequestInit)).status).toBe(200);
      expect(hits).toEqual(["PATCH"]);
    } finally {
      proxy.close();
    }
  });
});
