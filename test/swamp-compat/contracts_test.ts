// Swamp runtime contracts: the patterns Swamp's own
// code relies on, written as Deno tests so scripts/run-swamp-compat.ts runs
// them on Bun (with the polyfill) and on Deno (as the reference).
//
// Each case names the Swamp source it mirrors.

import { assert, assertEquals, assertStrictEquals } from "../differential/_assert.ts";
import { runChild, runScript } from "../differential/_child.ts";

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

// --- Dependency sniffing (B15) ----------------------------------------------
// The patterns Swamp's dependencies use to detect Deno, copied from the
// versions in test/swamp-compat/deps/swamp_deps.json, so they hold without
// installing the packages. scripts/run-swamp-deps.ts runs the packages
// themselves.

Deno.test("environment: isDeno from Deno.version.deno (environment 1.1.0, via ink's ansi-escapes)", () => {
  // environment/index.js: export const isDeno = globalThis.Deno?.version?.deno !== undefined;
  const g = globalThis as { Deno?: { version?: { deno?: string } } };
  assertStrictEquals(g.Deno?.version?.deno !== undefined, true);
  assert(/^\d+\.\d+\.\d+/.test(Deno.version.deno), Deno.version.deno);
});

Deno.test("chalk: supports-color's hasFlag() over Deno.args (chalk 5.6.2)", async () => {
  // chalk/source/vendor/supports-color/index.js. Deno.args must hold only the
  // script arguments: no runtime path, script path or runtime flags, and the
  // `--` terminator kept.
  const r = await runChild(
    `
    function hasFlag(flag, argv = globalThis.Deno ? globalThis.Deno.args : process.argv) {
      const prefix = flag.startsWith('-') ? '' : (flag.length === 1 ? '-' : '--');
      const position = argv.indexOf(prefix + flag);
      const terminatorPosition = argv.indexOf('--');
      return position !== -1 && (terminatorPosition === -1 || position < terminatorPosition);
    }
    console.log(JSON.stringify({
      args: Deno.args,
      color256: hasFlag("color=256"),
      noColor: hasFlag("no-color"),
      preload: hasFlag("preload"),
    }));
  `,
    { args: ["--color=256", "--", "--no-color"] },
  );
  assertEquals([r.code, JSON.parse(r.stdout)], [0, {
    args: ["--color=256", "--", "--no-color"],
    color256: true,
    noColor: false,
    preload: false,
  }]);
});

Deno.test("croner: Deno.unrefTimer on each rescheduled timeout lets the process exit (croner 9.1.0)", async () => {
  // croner/dist/croner.js: P(n){typeof Deno<"u"&&typeof Deno.unrefTimer<"u"?Deno.unrefTimer(n):n&&n.unref?.()}
  // A job created with { unref: true } reschedules a timeout every tick and
  // unrefs each one; only the ref'd timer below may keep the process alive.
  const r = await runChild(
    `
    function unref(id) {
      typeof Deno !== "undefined" && typeof Deno.unrefTimer !== "undefined" ? Deno.unrefTimer(id) : id?.unref?.();
    }
    let ticks = 0;
    function schedule() {
      unref(setTimeout(() => { ticks++; schedule(); }, 20));
    }
    schedule();
    const long = setInterval(() => {}, 1000);
    unref(long);
    setTimeout(() => console.log("ref'd timer done", ticks > 0), 150);
  `,
    { timeoutMs: 15_000 },
  );
  assertEquals([r.timedOut, r.code, r.stdout], [false, 0, "ref'd timer done true\n"]);
});

Deno.test("cliffy: getColumns() falls back to null when Deno.consoleSize() throws (@cliffy/internal 1.0.1)", async () => {
  // @cliffy/internal/runtime/get_columns.js, in a child with no terminal on
  // stdin, stdout or stderr.
  const r = await runChild(`
    function getColumns() {
      try {
        const { Deno, process } = globalThis;
        if (Deno) return Deno.consoleSize().columns ?? null;
        else if (process) return process.stdout.columns ?? null;
      } catch (_error) {
        return null;
      }
      throw new Error("unsupported runtime");
    }
    let error;
    try { Deno.consoleSize(); } catch (e) { error = e.constructor.name + ": " + e.message; }
    console.log(JSON.stringify({ columns: getColumns(), error }));
  `);
  // Measured on Deno 2.9.8 (Linux, macOS, Windows 11): a plain Error with this message.
  assertEquals([r.code, JSON.parse(r.stdout)], [0, {
    columns: null,
    error: "Error: Could not get console size: stdin, stdout, and stderr are not connected to a terminal",
  }]);
});

Deno.test("logtape: \"Deno\" in globalThis disposes sinks on unload at a natural exit (@logtape/logtape 2.0.7)", async () => {
  // @logtape/logtape/src/config.js: with "process" in globalThis and no Deno
  // global it would use process.on("exit"); with a Deno global it listens
  // for unload, which must fire when the event loop drains (and only once).
  const r = await runChild(`
    const viaProcess = "process" in globalThis && !("Deno" in globalThis);
    const dispose = () => console.log("disposed");
    if (viaProcess) process.on("exit", dispose);
    else if ("Deno" in globalThis) addEventListener("unload", dispose);
    setTimeout(() => console.log("last timer"), 20);
  `);
  assertEquals([r.code, r.stdout], [0, "last timer\ndisposed\n"]);
});

Deno.test("logtape: Deno.inspect with strAbbreviateSize/iterableLimit: Infinity (@logtape/logtape 2.0.7 formatter.js)", () => {
  // Expected strings measured on Deno 2.9.8.
  class Foo {
    a = 1;
    b = { c: [1, 2, 3] };
  }
  const o = { strAbbreviateSize: Infinity, iterableLimit: Infinity };
  assertStrictEquals(
    Deno.inspect(new Map<unknown, unknown>([["k", 1], ["j", { x: [1] }]]), o),
    'Map(2) { "k" => 1, "j" => { x: [ 1 ] } }',
  );
  assertStrictEquals(Deno.inspect(new Set([1, "a"]), o), 'Set(2) { 1, "a" }');
  assertStrictEquals(Deno.inspect(new Foo(), o), "Foo { a: 1, b: { c: [ 1, 2, 3 ] } }");
  const arr = Array.from({ length: 120 }, (_, i) => i);
  assertStrictEquals(Deno.inspect(arr, o).length, 622);
  assert(!Deno.inspect(arr, o).includes("more items"));
  assert(Deno.inspect(arr).endsWith("\n  ... 20 more items\n]"), "the default iterableLimit is 100");
  const map = new Map(arr.map((i) => [i, i]));
  assert(Deno.inspect(map, o).includes("119 => 119"));
  assert(Deno.inspect(map).endsWith("\n  ... 20 more items\n}"));
  assertStrictEquals(Deno.inspect({ s: "y".repeat(300) }, o), `{\n  s: "${"y".repeat(300)}"\n}`);
  assertStrictEquals(Deno.inspect({ a: { b: { c: { d: { e: 1 } } } } }, o), "{\n  a: {\n    b: { c: { d: { e: 1 } } }\n  }\n}");
});

Deno.test("Deno.noColor follows NO_COLOR (@std/fmt/colors, @cliffy/table, @cliffy/command)", async () => {
  const script = `console.log(JSON.stringify(Deno.noColor));`;
  // Measured on Deno 2.9.8: any non-empty value turns color off, "" does not.
  const unset = await runChild(script, { unset: ["NO_COLOR"] });
  const empty = await runChild(script, { env: { NO_COLOR: "" } });
  const one = await runChild(script, { env: { NO_COLOR: "1" } });
  const zero = await runChild(script, { env: { NO_COLOR: "0" } });
  assertEquals([unset.stdout, empty.stdout, one.stdout, zero.stdout], ["false\n", "false\n", "true\n", "true\n"]);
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
