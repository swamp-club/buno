/// <reference path="../../src/types/deno.d.ts" />
/**
 * Consumer check for `buno/types` (src/types/deno.d.ts). Only type-checked,
 * never run: `bunx tsc --noEmit -p test/types` (part of `bun run typecheck`).
 *
 * It uses the Deno APIs Swamp uses, the three global augmentations
 * (`fetch(…, { client })`, `WebSocketOptions`, `WorkerOptions.deno`), the
 * declarations rewritten by scripts/extract-deno-types.ts, unstable and
 * Phase 4 (types-only) members, and Bun's own APIs next to them, all under
 * `strict` and `skipLibCheck: false` with @types/bun.
 *
 * Each `@ts-expect-error` is a documented limitation or a negative control;
 * tsc fails on an unused one, so a limitation that goes away is noticed.
 */

export async function consumer(): Promise<void> {
  // Files, processes, env.
  const text: string = await Deno.readTextFile("x");
  await Deno.writeTextFile("x", text, { append: true });
  const cmd = new Deno.Command("ls", { args: ["-la"], stdout: "piped" });
  const out: Deno.CommandOutput = await cmd.output();
  new TextDecoder().decode(out.stdout);
  const child: Deno.ChildProcess = new Deno.Command("cat", { stdin: "piped" }).spawn();
  await child.stdin.getWriter().write(new Uint8Array([1]));
  const file: Deno.FsFile = await Deno.open("x", { read: true });
  await file.lock(true);
  file.close();
  const home: string | undefined = Deno.env.get("HOME");
  void home;
  for await (const entry of Deno.readDir(".")) {
    const name: string = entry.name;
    void name;
  }
  const watcher: Deno.FsWatcher = Deno.watchFs(".");
  watcher.close();
  try {
    await Deno.stat("missing");
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) void e.message;
  }
  Deno.addSignalListener("SIGINT", () => {});
  Deno.exitCode = 1;
  const os: typeof Deno.build.os = Deno.build.os;
  const standalone: boolean = Deno.build.standalone;
  const version: string = Deno.version.deno;
  void [os, standalone, version];

  // Permissions: PermissionStatus uses the rewritten EventListenerOrEventListenerObject.
  const status: Deno.PermissionStatus = await Deno.permissions.query({ name: "read", path: "." });
  status.addEventListener("change", () => {});
  status.addEventListener("change", { handleEvent: (_e: Event) => {} });

  // HTTP server, upgrade, net.
  const server: Deno.HttpServer = Deno.serve({ port: 0, onListen() {} }, (req: Request) => {
    if (req.headers.get("upgrade") === "websocket") return Deno.upgradeWebSocket(req).response;
    return new Response("ok");
  });
  await server.shutdown();
  const listener: Deno.TcpListener = Deno.listen({ port: 0 });
  listener.close();
  const tls: Deno.TlsConn = await Deno.connectTls({ hostname: "example.com", port: 443 });
  tls.close();

  // fetch: Deno's { client } overload next to Bun's own init fields.
  const client: Deno.HttpClient = Deno.createHttpClient({ caCerts: ["pem"] });
  await fetch("https://example.com", { client });
  await fetch(new Request("https://example.com"), { client, method: "GET" });
  await fetch(new URL("https://example.com"), { method: "POST", body: "x" });
  await fetch("https://example.com", { verbose: true }); // Bun-only init field
  // Matches Deno: `deno check` rejects this too (TS2353), there is no RequestInit.client.
  // @ts-expect-error `client` is not a RequestInit field
  new Request("https://example.com", { client });

  // WebSocket: Deno's WebSocketOptions (rewritten HeadersInit) is assignable to Bun's.
  const wsOptions: WebSocketOptions = { client, headers: { a: "b" }, protocols: ["p"] };
  new WebSocket("wss://example.com", wsOptions);
  new WebSocket("wss://example.com", { ...(client !== undefined ? { client } : {}), headers: { a: "b" } });
  new WebSocket("wss://example.com", { tls: { rejectUnauthorized: false } }); // Bun-only option
  // Known limitation: Bun's constructor takes Bun.WebSocketOptions (a type alias,
  // cannot be merged) and `var WebSocket` cannot be redeclared, so a literal
  // with `client` fails the excess-property check. Passes under `deno check`.
  // @ts-expect-error `client` is not in Bun.WebSocketOptions
  new WebSocket("wss://example.com", { client });
  client.close();

  // Worker: `deno` options reach Bun's Worker through the "bun" module augmentation.
  const worker = new Worker("./worker.ts", { type: "module", deno: { permissions: "none" } });
  worker.terminate();

  // FFI: uses the rewritten AllowSharedBufferSource.
  const lib = Deno.dlopen("libc.so.6", { getpid: { parameters: [], result: "i32" } });
  const pid: number = lib.symbols.getpid();
  void pid;
  const pointer = Deno.UnsafePointer.of(new Uint8Array(8));
  if (pointer) new Deno.UnsafePointerView(pointer).copyInto(new Uint8Array(8));
  lib.close();

  // Test API.
  Deno.test("name", () => {});
  Deno.test({ name: "steps", fn: async (t) => void (await t.step("s", () => {})) });

  // Unstable and Phase 4 members: types only, buno does not implement them yet.
  await Deno.bundle({ entrypoints: ["a.ts"], write: false });
  const kv: Deno.Kv = await Deno.openKv();
  kv.close();
  Deno.cron("job", "* * * * *", () => {});

  // The global object.
  const viaGlobal: typeof Deno = globalThis.Deno;
  void viaGlobal;

  // Bun's own APIs are untouched.
  const bunFile: Bun.BunFile = Bun.file("x");
  void bunFile;
  Bun.serve({ port: 0, fetch: () => new Response("ok") }).stop();

  // Negative control: the namespace is checked, not `any`.
  // @ts-expect-error not a member of Deno
  Deno.notAMember();
}
