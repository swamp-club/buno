/**
 * B12 — node:net / node:tls: listen({ reusePort }) and STARTTLS on a live connection
 * (Deno.listen({ reusePort }), Deno.startTls(conn)).
 */
import { connect, createServer, type Server, type Socket } from "node:net";
import { connect as tlsConnect, TLSSocket } from "node:tls";
import { assert, check, done, fixtures, freePort, info, onCleanup, platform, readFixture, row, Skip, withTimeout } from "./lib.ts";

row("b12", "node:net / node:tls (reusePort, STARTTLS upgrade of a live socket)");

const ca = await readFixture(fixtures.caCert);
const cert = await readFixture(fixtures.cert);
const key = await readFixture(fixtures.key);

function listen(srv: Server, opts: Record<string, unknown>): Promise<string | null> {
  return new Promise((resolve) => {
    srv.once("error", (e) => resolve(`${(e as NodeJS.ErrnoException).code ?? ""} ${e.message}`));
    srv.listen(opts, () => resolve(null));
  });
}

check("net listen({ reusePort: true }) twice on one port", async () => {
  if (platform.windows) throw new Skip("platform: SO_REUSEPORT unavailable on Windows");
  const port = await freePort();
  const hits = { a: 0, b: 0 };
  const a = createServer((s) => {
    hits.a++;
    s.end("a");
  });
  const b = createServer((s) => {
    hits.b++;
    s.end("b");
  });
  onCleanup(() => {
    a.close();
    b.close();
  });
  const errA = await listen(a, { port, host: "127.0.0.1", reusePort: true });
  const errB = await listen(b, { port, host: "127.0.0.1", reusePort: true });
  const ctrl = createServer();
  const errNoReuse = await listen(ctrl, { port, host: "127.0.0.1" });
  ctrl.close();
  const N = 40;
  for (let i = 0; i < N; i++) {
    await new Promise<void>((r) => {
      const c = connect(port, "127.0.0.1");
      c.on("data", () => {});
      c.on("close", () => r());
      c.on("error", () => r());
    });
  }
  assert(errA === null && errB === null, "both listeners bound", { errA, errB });
  return { hits, bothReceived: hits.a > 0 && hits.b > 0, thirdWithoutReusePort: errNoReuse ?? "bound (unexpected)" };
});

check("Bun.listen({ reusePort: true }) twice on one port (fallback)", async () => {
  if (platform.windows) throw new Skip("platform: SO_REUSEPORT unavailable on Windows");
  const port = await freePort();
  const mk = () =>
    Bun.listen({ hostname: "127.0.0.1", port, reusePort: true, socket: { data() {}, open(s: { end(): void }) { s.end(); } } } as any);
  const l1 = mk();
  let second: string;
  try {
    const l2 = mk();
    second = "bound";
    l2.stop(true);
  } catch (e) {
    second = (e as Error).message;
  }
  l1.stop(true);
  return info({ second });
});

check("STARTTLS: plain exchange, then upgrade both ends of the live socket", async () => {
  const port = await freePort();
  const log: string[] = [];
  const server = createServer((plain: Socket) => {
    plain.once("data", (d) => {
      log.push(`server got plain: ${d.toString().trim()}`);
      plain.write("OK STARTTLS\n", () => {
        const secure = new TLSSocket(plain, { isServer: true, cert, key });
        secure.on("data", (m) => {
          log.push(`server got secure: ${m.toString().trim()}`);
          secure.end(`echo ${m.toString().trim()}`);
        });
        secure.on("error", (e) => log.push(`server tls error: ${e.message}`));
      });
    });
  });
  onCleanup(() => server.close());
  await listen(server, { port, host: "127.0.0.1" });
  const result = await withTimeout(
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const plain = connect(port, "127.0.0.1", () => plain.write("STARTTLS\n"));
      plain.once("data", (d) => {
        const greeting = d.toString().trim();
        plain.removeAllListeners("data");
        const secure = tlsConnect({ socket: plain, ca, servername: "localhost" }, () => {
          const info = { authorized: secure.authorized, protocol: secure.getProtocol(), cipher: secure.getCipher()?.name };
          secure.write("hello-secure");
          let reply = "";
          secure.on("data", (m) => (reply += m.toString()));
          secure.on("end", () => resolve({ greeting, ...info, reply }));
        });
        secure.on("error", reject);
      });
      plain.on("error", reject);
    }),
    10_000,
  );
  assert(result.reply === "echo hello-secure" && result.authorized === true, "secure echo over the upgraded socket", { result, log });
  return { ...result, serverLog: log };
});

await done();
