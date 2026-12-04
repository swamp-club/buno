// Swamp runtime contracts (item 23, item 46 §7.3): the patterns Swamp's own
// code relies on, written as Deno tests so scripts/run-swamp-compat.ts runs
// them on Bun (with the polyfill) and on Deno (as the reference).
//
// Each case names the Swamp source it mirrors.

import { assert, assertEquals, assertStrictEquals } from "../differential/_assert.ts";
import { runScript } from "../differential/_child.ts";

const unix = Deno.build.os !== "windows";
const dec = new TextDecoder();

// src/infrastructure/process/awaited_command.ts
function awaitedCommand(
  Native: typeof Deno.Command,
  marker: { awaitedChildEnv(): Record<string, string> },
): typeof Deno.Command {
  return class Command extends Native {
    readonly #command: string | URL;
    readonly #options: Deno.CommandOptions | undefined;

    constructor(command: string | URL, options?: Deno.CommandOptions) {
      super(command, options);
      this.#command = command;
      this.#options = options;
    }

    override output(): Promise<Deno.CommandOutput> {
      return this.#awaited()?.output() ?? super.output();
    }

    override outputSync(): Deno.CommandOutput {
      return this.#awaited()?.outputSync() ?? super.outputSync();
    }

    #awaited(): Deno.Command | undefined {
      const env = marker.awaitedChildEnv();
      if (Object.keys(env).length === 0 || this.#options?.clearEnv) return undefined;
      return new Native(this.#command, { ...this.#options, env: { ...env, ...this.#options?.env } });
    }
  };
}

Deno.test({ name: "awaitedCommand: subclass with super.output()/outputSync()", ignore: !unix }, async () => {
  let env: Record<string, string> = {};
  const Command = awaitedCommand(Deno.Command, { awaitedChildEnv: () => env });
  const script = ["-c", 'printf "%s" "${SWAMP_AWAITED-none}"'];

  const plain = await new Command("sh", { args: script }).output();
  assertStrictEquals(dec.decode(plain.stdout), "none", "no marker: super.output()");
  assertStrictEquals(dec.decode(new Command("sh", { args: script }).outputSync().stdout), "none");

  env = { SWAMP_AWAITED: "lock-1" };
  const awaited = await new Command("sh", { args: script }).output();
  assertStrictEquals(dec.decode(awaited.stdout), "lock-1", "marker env reaches the child");
  assertStrictEquals(dec.decode(new Command("sh", { args: script }).outputSync().stdout), "lock-1");

  // spawn() is inherited unchanged.
  const child = new Command("sh", { args: ["-c", "exit 0"], stdout: "null" }).spawn();
  assertStrictEquals((await child.status).success, true);
  assert(new Command("sh") instanceof Deno.Command);
});

Deno.test("Deno.exit replacement: bound original, throwing stand-in (bundle_probe.ts)", async () => {
  const r = await runScript(`
    class ExitAtImport extends Error { constructor(code) { super("exit(" + code + ")"); this.code = code; } }
    const exit = Deno.exit.bind(Deno);
    Deno.exit = (code) => { throw new ExitAtImport(code ?? 0); };
    let caught;
    try { Deno.exit(5); } catch (e) { caught = e; }
    console.log(caught instanceof ExitAtImport, caught.code);
    try { Deno.exit(); } catch (e) { console.log(e.code); }
    exit(6);
  `);
  assertEquals([r.code, r.stdout], [6, "true 5\n0\n"]);
});

Deno.test("Deno.exit() falls back to Deno.exitCode", async () => {
  const r = await runScript(`Deno.exitCode = 4; queueMicrotask(() => Deno.exit());`);
  assertStrictEquals(r.code, 4);
});

Deno.test("bundle_probe isolation: errors and rejections at import are swallowed", async () => {
  // src/infrastructure/runtime/bundle_probe.ts installProbeIsolation()
  const r = await runScript(`
    globalThis.addEventListener("error", (event) => event.preventDefault());
    globalThis.addEventListener("unhandledrejection", (event) => event.preventDefault());
    const output = [];
    const capture = (...args) => {
      output.push(args.map((arg) => typeof arg === "string" ? arg : Deno.inspect(arg)).join(" "));
    };
    const realLog = console.log;
    for (const m of ["log", "info", "warn", "error", "debug", "trace"]) console[m] = capture;

    // What a misbehaving extension might do at import time.
    setTimeout(() => { throw new Error("thrown at import"); }, 0);
    Promise.reject(new Error("rejected at import"));
    console.log("noise", { a: 1 });
    console.error(new Map([["k", 1]]));

    setTimeout(() => {
      realLog(JSON.stringify(output));
      realLog("survived");
    }, 50);
  `);
  assertEquals([r.code, r.stdout], [0, '["noise { a: 1 }","Map(1) { \\"k\\" => 1 }"]\nsurvived\n']);
});

Deno.test("unload fires on Deno.exit() (process_executor.ts, auth_gate_warning.ts)", async () => {
  const r = await runScript(`
    globalThis.addEventListener("unload", () => console.log("hook 1"));
    globalThis.addEventListener("unload", () => console.log("hook 2"));
    setTimeout(() => Deno.exit(0), 0);
  `);
  assertEquals([r.code, r.stdout], [0, "hook 1\nhook 2\n"]);
});

Deno.test({ name: "detached children: unload kills the process group", ignore: !unix }, async () => {
  // process_executor.ts: detached: true, then Deno.kill(-pgid, "SIGKILL") on unload.
  const r = await runScript(`
    const child = new Deno.Command("sh", {
      args: ["-c", "sleep 30 & echo $!; wait"],
      detached: true,
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    const grandchild = Number(new TextDecoder().decode(value).trim());
    globalThis.addEventListener("unload", () => {
      try { Deno.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    });
    console.log(grandchild);
    Deno.exit(0);
  `);
  assertStrictEquals(r.code, 0);
  const grandchild = Number(r.stdout.trim());
  assert(grandchild > 0, r.stdout + r.stderr);
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      Deno.kill(grandchild, 0 as unknown as Deno.Signal);
      await new Promise((res) => setTimeout(res, 20));
    } catch {
      alive = false;
    }
  }
  assertStrictEquals(alive, false, "the detached group was killed on unload");
});

Deno.test("AsyncLocalStorage-backed Deno.env via Object.defineProperty", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const store = new AsyncLocalStorage<Record<string, string>>();
  const original = {
    get: Object.getOwnPropertyDescriptor(Deno.env, "get")!,
    has: Object.getOwnPropertyDescriptor(Deno.env, "has")!,
    toObject: Object.getOwnPropertyDescriptor(Deno.env, "toObject")!,
  };
  const get = Deno.env.get.bind(Deno.env);
  const has = Deno.env.has.bind(Deno.env);
  const toObject = Deno.env.toObject.bind(Deno.env);
  try {
    Object.defineProperty(Deno.env, "get", {
      configurable: true,
      writable: true,
      value: (k: string) => store.getStore()?.[k] ?? get(k),
    });
    Object.defineProperty(Deno.env, "has", {
      configurable: true,
      writable: true,
      value: (k: string) => (store.getStore() !== undefined && k in store.getStore()!) || has(k),
    });
    Object.defineProperty(Deno.env, "toObject", {
      configurable: true,
      writable: true,
      value: () => ({ ...toObject(), ...store.getStore() }),
    });
    const seen = await Promise.all(
      ["a", "b"].map((v) =>
        store.run({ SWAMP_SCOPED: v }, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return [Deno.env.get("SWAMP_SCOPED"), Deno.env.has("SWAMP_SCOPED"), Deno.env.toObject().SWAMP_SCOPED];
        })
      ),
    );
    assertEquals(seen, [["a", true, "a"], ["b", true, "b"]]);
    assertStrictEquals(Deno.env.get("SWAMP_SCOPED"), undefined);
  } finally {
    for (const [k, d] of Object.entries(original)) Object.defineProperty(Deno.env, k, d);
  }
  assertStrictEquals(Deno.env.get, original.get.value);
});

Deno.test("Object.defineProperty(Deno, \"args\") and reassigned stdio methods", async () => {
  const r = await runScript(`
    Object.defineProperty(Deno, "args", { value: ["model", "run"], configurable: true });
    const chunks = [];
    const realWrite = Deno.stdout.write.bind(Deno.stdout);
    Deno.stdout.write = (p) => { chunks.push(new TextDecoder().decode(p)); return Promise.resolve(p.byteLength); };
    Deno.stderr.writeSync = (p) => p.byteLength;
    await Deno.stdout.write(new TextEncoder().encode("captured"));
    Deno.stderr.writeSync(new TextEncoder().encode("dropped"));
    await realWrite(new TextEncoder().encode(JSON.stringify({ args: Deno.args, chunks }) + "\\n"));
  `);
  assertEquals([r.code, r.stdout, r.stderr], [0, '{"args":["model","run"],"chunks":["captured"]}\n', ""]);
});

Deno.test("Deno.inspect canary (cel_js_secret_proxy_pin_test.ts)", () => {
  class Secret {
    readonly #value: string;
    constructor(value: string) {
      this.#value = value;
    }
    [Symbol.for("Deno.customInspect")]() {
      return "Secret {}";
    }
    get value() {
      return this.#value;
    }
  }
  const s = new Secret("hunter2");
  assertStrictEquals(Deno.inspect(s), "Secret {}");
  assertStrictEquals(Deno.inspect({ a: s }), "{ a: Secret {} }");
});

// src/serve/local_dashboard_server.ts: the socket is a WeakMap key and gets
// listeners before the handler returns the response.
// src/serve/workspace_router.ts: the upgrade happens after awaiting an
// upstream WebSocket, with the upstream's protocol, inside try/catch.
Deno.test("upgradeWebSocket: WeakMap-keyed socket, upgrade after await (local_dashboard_server.ts, workspace_router.ts)", async () => {
  const upstream = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req, { protocol: "swamp.v1" });
    socket.onmessage = (e) => socket.send(`upstream:${e.data}`);
    return response;
  });
  const sourceIp = new WeakMap<WebSocket, string>();
  const relayed: string[] = [];
  const router = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req, info) => {
    // Read before upgrading: Deno closes the request on upgrade.
    const ip = (info.remoteAddr as Deno.NetAddr).hostname;
    const up = new WebSocket(`ws://127.0.0.1:${(upstream.addr as Deno.NetAddr).port}/`, ["swamp.v1"]);
    await new Promise((resolve, reject) => {
      up.onopen = resolve;
      up.onerror = reject;
    });
    let upgraded: { socket: WebSocket; response: Response };
    try {
      upgraded = Deno.upgradeWebSocket(req, { protocol: up.protocol });
    } catch {
      up.close();
      return new Response("not a websocket", { status: 400 });
    }
    const { socket, response } = upgraded;
    sourceIp.set(socket, ip);
    socket.onmessage = (e) => up.send(e.data);
    up.onmessage = (e) => {
      relayed.push(`${sourceIp.get(socket)} ${e.data}`);
      socket.send(e.data);
    };
    socket.onclose = () => up.close();
    return response;
  });
  try {
    const port = (router.addr as Deno.NetAddr).port;
    const plain = await fetch(`http://127.0.0.1:${port}/`);
    assertStrictEquals(plain.status, 400);
    await plain.body?.cancel();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, ["swamp.v1"]);
    const reply = await new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send("hello");
      ws.onmessage = (e) => resolve(e.data);
      ws.onerror = reject;
    });
    assertStrictEquals(ws.protocol, "swamp.v1");
    assertStrictEquals(reply, "upstream:hello");
    assertEquals(relayed, ["127.0.0.1 upstream:hello"]);
    const closed = new Promise((r) => (ws.onclose = r));
    ws.close();
    await closed;
  } finally {
    await router.shutdown();
    await upstream.shutdown();
  }
});

// src/serve/direct_client.ts: a direct-TCP client reaches a specific plain
// HTTP listener with the original authority, for fetch and WebSocket.
Deno.test("createHttpClient direct TCP for fetch and WebSocket (direct_client.ts, remote_run.ts)", async () => {
  const seen: string[] = [];
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
    seen.push(`${req.headers.get("host")} ${new URL(req.url).pathname}`);
    if (req.headers.get("upgrade") === "websocket") {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onopen = () => socket.send("ws ok");
      return response;
    }
    return new Response("fetch ok");
  });
  const client = Deno.createHttpClient({
    proxy: { transport: "tcp", hostname: "127.0.0.1", port: (server.addr as Deno.NetAddr).port },
  });
  try {
    assertStrictEquals(await (await fetch("http://leader.swamp.internal:7000/api", { client })).text(), "fetch ok");
    const ws = new WebSocket("ws://leader.swamp.internal:7000/feed", {
      client,
      headers: { authorization: "Bearer t" },
    });
    const msg = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (e) => resolve(e.data);
      ws.onerror = reject;
    });
    assertStrictEquals(msg, "ws ok");
    const closed = new Promise((r) => (ws.onclose = r));
    ws.close();
    await closed;
    assertEquals(seen, ["leader.swamp.internal:7000 /api", "leader.swamp.internal:7000 /feed"]);
  } finally {
    client.close();
    await server.shutdown();
  }
});
