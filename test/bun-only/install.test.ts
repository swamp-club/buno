// installDenoGlobal / uninstallDenoGlobal: force, restore, option flags,
// and the lifecycle bridges they install.

import { afterEach, describe, expect, test } from "bun:test";
import { dirname, relative, resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { globalEventsInstalled } from "../../src/globals/events.ts";
import { bunoVersion, Deno, installDenoGlobal, isBuno, uninstallDenoGlobal } from "../../src/index.ts";
import { trackedTimerCount } from "../../src/timers.ts";

const g = globalThis as Record<string, unknown>;
const repo = resolve(import.meta.dir, "../..");

afterEach(() => {
  uninstallDenoGlobal();
  delete g.Deno;
});

async function runBun(
  source: string,
  preload = true,
  env: Record<string, string | undefined> = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = preload ? ["--preload", "./src/polyfill.ts", "-e", source] : ["-e", source];
  const p = Bun.spawn([process.execPath, ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

describe("installDenoGlobal", () => {
  test("defines globalThis.Deno with Deno's descriptor", () => {
    delete g.Deno;
    expect(installDenoGlobal()).toBe(Deno);
    const d = Object.getOwnPropertyDescriptor(globalThis, "Deno")!;
    expect([d.value === Deno, d.writable, d.enumerable, d.configurable]).toEqual([true, false, true, true]);
  });

  test("is idempotent", () => {
    delete g.Deno;
    installDenoGlobal();
    expect(installDenoGlobal()).toBe(Deno);
    expect(g.Deno).toBe(Deno);
  });

  test("keeps an existing Deno unless force, and uninstall restores it", () => {
    const other = { other: true };
    Object.defineProperty(globalThis, "Deno", { value: other, writable: true, configurable: true });
    expect(installDenoGlobal()).toBe(other as never);
    expect(g.Deno).toBe(other);

    expect(installDenoGlobal({ force: true })).toBe(Deno);
    expect(g.Deno).toBe(Deno);

    uninstallDenoGlobal();
    expect(g.Deno).toBe(other);
    const d = Object.getOwnPropertyDescriptor(globalThis, "Deno")!;
    expect(d.writable).toBe(true);
  });

  test("uninstall removes the global when there was none", () => {
    delete g.Deno;
    installDenoGlobal();
    uninstallDenoGlobal();
    expect("Deno" in globalThis).toBe(false);
    // A second uninstall is a no-op.
    uninstallDenoGlobal();
  });

  test("uninstall leaves a Deno that someone else installed afterwards", () => {
    delete g.Deno;
    installDenoGlobal();
    const replacement = { replacement: true };
    Object.defineProperty(globalThis, "Deno", { value: replacement, configurable: true });
    uninstallDenoGlobal();
    expect(g.Deno).toBe(replacement);
  });

  test("patchGlobalEvents defaults to true and is undone by uninstall", () => {
    const exitBefore = process.listenerCount("exit");
    const beforeExitBefore = process.listenerCount("beforeExit");
    delete g.Deno;
    installDenoGlobal();
    expect(globalEventsInstalled()).toBe(true);
    expect(Object.getOwnPropertyDescriptor(globalThis, "onunhandledrejection")?.get).toBeFunction();
    uninstallDenoGlobal();
    expect(globalEventsInstalled()).toBe(false);
    expect(process.listenerCount("exit")).toBe(exitBefore);
    expect(process.listenerCount("beforeExit")).toBe(beforeExitBefore);
  });

  test("patchGlobalEvents: false installs no bridges", () => {
    delete g.Deno;
    installDenoGlobal({ patchGlobalEvents: false });
    expect(globalEventsInstalled()).toBe(false);
  });

  test("patchTimers resolves numeric ids and forgets fired timers", async () => {
    delete g.Deno;
    const original = globalThis.setTimeout;
    installDenoGlobal({ patchTimers: true });
    expect(globalThis.setTimeout).not.toBe(original);
    const before = trackedTimerCount();
    let fired = false;
    const t = setTimeout(() => {
      fired = true;
    }, 1);
    const id = Number(t);
    expect(trackedTimerCount()).toBe(before + 1);
    Deno.unrefTimer(id);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    Deno.refTimer(id);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(true);
    await new Promise((r) => original(r, 20));
    expect(fired).toBe(true);
    expect(trackedTimerCount()).toBe(before);
    const i = setInterval(() => {}, 1000);
    clearInterval(i);
    expect(trackedTimerCount()).toBe(before);
    uninstallDenoGlobal();
    expect(globalThis.setTimeout).toBe(original);
  });

  test("without patchTimers, timer objects still work and numbers are ignored", () => {
    delete g.Deno;
    installDenoGlobal();
    const t = setTimeout(() => {}, 1000);
    Deno.unrefTimer(t as unknown as number);
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    Deno.refTimer(Number(t));
    expect((t as unknown as { hasRef(): boolean }).hasRef()).toBe(false);
    clearTimeout(t);
  });

  test("version overrides apply until uninstall", () => {
    delete g.Deno;
    installDenoGlobal({ version: { deno: "9.9.9" } });
    expect(Deno.version.deno).toBe("9.9.9");
    expect(Deno.version.typescript).toBe("6.0.3");
    uninstallDenoGlobal();
    installDenoGlobal();
    expect(Deno.version.deno).toBe("2.9.8");
  });

  test("a permissions policy applies until uninstall", () => {
    delete g.Deno;
    installDenoGlobal({ permissions: { write: false, net: "prompt" } });
    expect(Deno.permissions.querySync({ name: "write" }).state).toBe("denied");
    expect(Deno.permissions.querySync({ name: "net" }).state).toBe("prompt");
    expect(Deno.permissions.querySync({ name: "read" }).state).toBe("granted");
    uninstallDenoGlobal();
    installDenoGlobal();
    expect(Deno.permissions.querySync({ name: "write" }).state).toBe("granted");
  });

  test("patchFetch and patchWebSocket wrap the globals until uninstall", () => {
    delete g.Deno;
    const fetchBefore = globalThis.fetch;
    const wsBefore = globalThis.WebSocket;
    installDenoGlobal({ patchFetch: true, patchWebSocket: true });
    expect(globalThis.fetch).not.toBe(fetchBefore);
    expect(globalThis.WebSocket).not.toBe(wsBefore);
    uninstallDenoGlobal();
    expect(globalThis.fetch).toBe(fetchBefore);
    expect(globalThis.WebSocket).toBe(wsBefore);
  });

  test("patchUrl wraps URL and Request, and uninstall restores them", () => {
    delete g.Deno;
    const urlBefore = globalThis.URL;
    const requestBefore = globalThis.Request;
    installDenoGlobal({ patchUrl: true });
    expect(globalThis.URL).not.toBe(urlBefore);
    expect(globalThis.Request).not.toBe(requestBefore);
    expect(globalThis.URL.prototype).toBe(urlBefore.prototype);
    expect(new URL("http://a/").constructor).toBe(globalThis.URL);
    expect(new Request("http://a/").constructor).toBe(globalThis.Request);
    expect(() => new URL("nope")).toThrow("Invalid URL: 'nope'");
    uninstallDenoGlobal();
    expect(globalThis.URL).toBe(urlBefore);
    expect(globalThis.Request).toBe(requestBefore);
    expect(urlBefore.prototype.constructor).toBe(urlBefore);
    expect(requestBefore.prototype.constructor).toBe(requestBefore);
    expect(() => new URL("nope")).toThrow("Invalid URL");
  });

  test("patchUrl: false leaves URL and Request alone", () => {
    delete g.Deno;
    const urlBefore = globalThis.URL;
    const requestBefore = globalThis.Request;
    installDenoGlobal({ patchUrl: false });
    expect(globalThis.URL).toBe(urlBefore);
    expect(globalThis.Request).toBe(requestBefore);
  });
});

describe("exports", () => {
  test("isBuno and bunoVersion", () => {
    expect(isBuno).toBe(true);
    expect(bunoVersion).toBe(pkg.version);
  });

  test("Deno.version.deno is the clean reference semver", () => {
    expect(Deno.version.deno).toBe("2.9.8");
  });
});

describe("lifecycle bridges in a child process", () => {
  test("preventDefault on unhandledrejection keeps the process alive", async () => {
    const r = await runBun(`
      addEventListener("unhandledrejection", (e) => e.preventDefault());
      Promise.reject(new Error("x"));
      setTimeout(() => console.log("alive"), 30);
    `);
    expect([r.code, r.stdout]).toEqual([0, "alive\n"]);
  });

  test("unload fires once on Deno.exit()", async () => {
    const r = await runBun(`
      addEventListener("unload", () => console.log("unload"));
      Deno.exit(4);
    `);
    expect([r.code, r.stdout]).toEqual([4, "unload\n"]);
  });

  test("Deno.exit can be replaced (Swamp's exit interception)", async () => {
    const r = await runBun(`
      const realExit = Deno.exit;
      Deno.exit = (code) => { console.log("intercepted", code); realExit(0); };
      Deno.exit(9);
    `);
    expect([r.code, r.stdout]).toEqual([0, "intercepted 9\n"]);
  });

  test("with patchGlobalEvents: false, listeners do not see rejections", async () => {
    const r = await runBun(
      `
      const { installDenoGlobal } = await import("./src/index.ts");
      installDenoGlobal({ patchGlobalEvents: false });
      addEventListener("unhandledrejection", (e) => { console.log("seen"); e.preventDefault(); });
      Promise.reject(new Error("unbridged"));
      setTimeout(() => console.log("not reached"), 100);
    `,
      false,
    );
    expect(r.stdout).toBe("");
    expect(r.code).not.toBe(0);
  });

  // buno reports a fatal rejection (and an uncaught error no listener
  // prevented) itself; the report must read as Bun's own, including the
  // GitHub Actions annotations Bun adds in CI unless an AI agent runs it.
  const fatalSources = [
    ["an Error", `Promise.reject(new Error("boom"))`],
    ["an Error with a cause", `Promise.reject(new Error("outer", { cause: new Error("inner") }))`],
    [
      "a cause chain ending in a non-Error",
      `Promise.reject(new Error("a", { cause: new TypeError("b", { cause: new RangeError("c", { cause: "d" }) }) }))`,
    ],
    ["a multi-line message", `Promise.reject(new TypeError("first: 50%, x\\r\\nsecond\\nthird\\nfourth"))`],
    ["a message with ANSI colors", `Promise.reject(new Error("\\x1b[31mred\\x1b[0m done\\x1b"))`],
    ["an Error with no name or message", `const e = new Error(); e.name = ""; Promise.reject(e)`],
    ["a custom Error class", `class Custom extends Error { name = "Custom:Err,x" }; Promise.reject(new Custom("m"))`],
    ["an Error from nested calls", `function f() { return Promise.reject(new Error("n")); } async function g() { await f(); } g()`],
    [
      "an AggregateError",
      `Promise.reject(new AggregateError([new Error("a1"), new RangeError("a2", { cause: new Error("c2") }), "plain", 7], "agg"))`,
    ],
    ["an empty AggregateError", `Promise.reject(new AggregateError([], "none"))`],
    ["a number", `Promise.reject(42)`],
    ["a string", `Promise.reject("str")`],
    ["a multi-line string", `Promise.reject("a\\nb%c:d,e")`],
    ["null", `Promise.reject(null)`],
    ["undefined", `Promise.reject(undefined)`],
    ["a symbol", `Promise.reject(Symbol("s"))`],
    ["a bigint", `Promise.reject(10n)`],
    ["an object", `Promise.reject({ a: 1 })`],
    ["an array", `Promise.reject([1, 2])`],
    ["a function", `Promise.reject(() => 1)`],
  ] as const;
  const scrubbed = (extra: Record<string, string>): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const k of ["GITHUB_ACTIONS", "GITHUB_WORKSPACE", "AGENT", "CLAUDECODE", "REPL_ID", "RUNNER_DEBUG"]) delete env[k];
    return { ...env, ...extra };
  };
  const fatalEnvs = [
    ["outside CI", scrubbed({}), false],
    ["on GitHub Actions", scrubbed({ GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: repo }), true],
    ["on GitHub Actions with a parent workspace", scrubbed({ GITHUB_ACTIONS: "1", GITHUB_WORKSPACE: dirname(repo) }), true],
    ["on GitHub Actions without a workspace", scrubbed({ GITHUB_ACTIONS: "yes" }), true],
    ["on GitHub Actions under an AI agent", scrubbed({ GITHUB_ACTIONS: "true", CLAUDECODE: "1" }), false],
    ["on GitHub Actions with AGENT=0", scrubbed({ GITHUB_ACTIONS: "true", AGENT: "0", CLAUDECODE: "1" }), true],
    ["on GitHub Actions with GITHUB_ACTIONS=false", scrubbed({ GITHUB_ACTIONS: "False" }), false],
  ] as const;
  describe.each(fatalEnvs)("%s", (_, env, annotated) => {
    test.each(fatalSources)("a fatal report of %s reads as plain Bun's", async (_, source) => {
      const [buno, bun] = await Promise.all([runBun(source, true, env), runBun(source, false, env)]);
      const footer = /\s*Bun v[^\n]*\n?$/;
      expect(bun.stderr).toMatch(footer);
      expect(bun.stderr.includes("\n::error ")).toBe(annotated);
      expect(buno.code).toBe(1);
      expect(buno.stderr.trimEnd()).toBe(bun.stderr.replace(footer, "").trimEnd());
    });

    // Bun reports an uncaught throw at its throw site, which JavaScript cannot
    // recover once it reaches \`uncaughtException\`, so buno reports the stack
    // the Error captured. The annotations follow it.
    test("an uncaught Error an error listener did not prevent is annotated like Bun's", async () => {
      const source = `addEventListener("error", () => {});
function thrower() { throw new RangeError("thrown", { cause: new Error("why") }); }
setTimeout(thrower);`;
      const r = await runBun(source, true, env);
      expect(r.code).toBe(1);
      // The report prints each Error's own frame; the annotations repeat them.
      const frames = [...r.stderr.matchAll(/^ {6}at thrower \((.*):2:(\d+)\)$/gm)];
      expect(frames.map((m) => m[1])).toEqual([resolve(repo, "[eval]"), resolve(repo, "[eval]")]);
      const [outer, inner] = frames.map((m) => ({ line: m[0], col: m[2] }));
      const notes = r.stderr.split("\n").filter((l) => l.startsWith("::error "));
      if (!annotated) return void expect(notes).toEqual([]);
      const file = relative(env.GITHUB_WORKSPACE ?? repo, resolve(repo, "[eval]"));
      expect(notes).toEqual([
        `::error file=${file},line=2,col=${inner!.col},title=error: why::%0A${inner!.line}`,
        `::error file=${file},line=2,col=${outer!.col},title=RangeError: thrown::%0A${outer!.line}`,
      ]);
    });
  });
});
