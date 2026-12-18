// Invalid-URL errors from URL, fetch, Request and WebSocket (agenda item 96),
// and the URL/Request behavior the wrappers must keep. Expected values are
// Deno 2.9.9 behavior.

import { assert, assertEquals, assertStrictEquals, errorShape } from "./_assert.ts";

const MALFORMED = ["test", "test/health", "http://[::1", "http://exa mple.com", "https://user:pass@host:99999/", ""];

const stringish = { toString: () => "nope" };

async function rejection(p: () => Promise<unknown>): Promise<[string, string, boolean]> {
  try {
    await p();
  } catch (err) {
    const e = err as Error;
    return [e.constructor.name, e.message, "code" in e];
  }
  throw new Error("expected a rejection");
}

function thrown(fn: () => unknown): [string, string, boolean] {
  try {
    fn();
  } catch (err) {
    const e = err as Error;
    return [e.constructor.name, e.message, "code" in e];
  }
  throw new Error("expected a throw");
}

Deno.test("new URL() with an invalid URL throws Invalid URL: '<input>'", () => {
  for (const input of MALFORMED) {
    assertEquals(thrown(() => new URL(input)), ["TypeError", `Invalid URL: '${input}'`, false], input);
  }
  assertEquals(thrown(() => new URL(1 as unknown as string)), ["TypeError", "Invalid URL: '1'", false]);
  assertEquals(thrown(() => new URL(stringish as unknown as string)), ["TypeError", "Invalid URL: 'nope'", false]);
  assertEquals(thrown(() => new URL("it's")), ["TypeError", "Invalid URL: 'it's'", false]);
});

Deno.test("new URL() names a base that is not empty", () => {
  assertEquals(errorShape(() => new URL("test", "bad")), ["TypeError", "Invalid URL: 'test' with base 'bad'"]);
  assertEquals(errorShape(() => new URL("x", "")), ["TypeError", "Invalid URL: 'x'"]);
  assertEquals(errorShape(() => new URL("x", undefined)), ["TypeError", "Invalid URL: 'x'"]);
  assertEquals(errorShape(() => new URL("http://[", new URL("http://a/b"))), [
    "TypeError",
    "Invalid URL: 'http://[' with base 'http://a/b'",
  ]);
});

Deno.test("fetch() with an invalid URL rejects with Invalid URL: '<input>'", async () => {
  for (const input of MALFORMED) {
    const p = fetch(input);
    assert(p instanceof Promise, "fetch returns a promise");
    assertEquals(await rejection(() => p), ["TypeError", `Invalid URL: '${input}'`, false], input);
  }
  assertEquals(await rejection(() => fetch(5 as unknown as string)), ["TypeError", "Invalid URL: '5'", false]);
  assertEquals(await rejection(() => fetch(stringish as unknown as string)), ["TypeError", "Invalid URL: 'nope'", false]);
});

Deno.test("fetch() with a client and an invalid URL rejects with Invalid URL: '<input>'", async () => {
  const plain = Deno.createHttpClient({});
  const direct = Deno.createHttpClient({ proxy: { transport: "tcp", hostname: "127.0.0.1", port: 1 } });
  try {
    for (const client of [plain, direct]) {
      assertEquals(await rejection(() => fetch("test/health", { client })), ["TypeError", "Invalid URL: 'test/health'", false]);
    }
  } finally {
    plain.close();
    direct.close();
  }
});

Deno.test("new Request() with an invalid URL throws Invalid URL: '<input>'", () => {
  for (const input of MALFORMED) {
    assertEquals(thrown(() => new Request(input)), ["TypeError", `Invalid URL: '${input}'`, false], input);
  }
  assertEquals(thrown(() => new Request(stringish as unknown as string)), ["TypeError", "Invalid URL: 'nope'", false]);
  assertEquals(errorShape(() => new Request("x", { method: "POST", body: "b" })), ["TypeError", "Invalid URL: 'x'"]);
});

Deno.test("new WebSocket() with an invalid URL throws a SyntaxError DOMException", () => {
  const shape = (url: string) => {
    try {
      new WebSocket(url);
    } catch (err) {
      const e = err as DOMException;
      return [e instanceof DOMException, e.name, e.message, e.code];
    }
    throw new Error("expected a throw");
  };
  assertEquals(shape("bad"), [true, "SyntaxError", "Invalid URL: 'bad'", 12]);
  assertEquals(shape("http://["), [true, "SyntaxError", "Invalid URL: 'http://['", 12]);
  assertEquals(shape("ftp://x/"), [
    true,
    "SyntaxError",
    "Only ws & wss schemes are allowed in a WebSocket URL: received ftp:",
    12,
  ]);
});

Deno.test("a Symbol URL throws a TypeError from fetch() and WebSocket, not Invalid URL", async () => {
  // The texts differ between the runtimes ("Symbol value" / "symbol").
  const sym = Symbol("s") as unknown as string;
  const [name, message] = await rejection(() => fetch(sym));
  assertEquals([name, message.startsWith("Invalid URL")], ["TypeError", false]);
  const [wsName, wsMessage] = errorShape(() => new WebSocket(sym));
  assertEquals([wsName, wsMessage.startsWith("Invalid URL")], ["TypeError", false]);
});

Deno.test("URL keeps its statics, identity and subclassing", () => {
  assertStrictEquals(URL.name, "URL");
  assertStrictEquals(URL.length, 1);
  assertStrictEquals(URL.canParse("x"), false);
  assertStrictEquals(URL.canParse("http://a/"), true);
  assertStrictEquals(URL.parse("x"), null);
  const parsed = URL.parse("http://a/b");
  assert(parsed instanceof URL);
  assertStrictEquals(parsed.href, "http://a/b");
  const u = new URL("../c?d=1", "http://a/b/e");
  assertStrictEquals(u.href, "http://a/c?d=1");
  assertStrictEquals(u.constructor, URL);
  assertStrictEquals(Object.getPrototypeOf(u), URL.prototype);
  assertEquals(typeof URL.createObjectURL, "function");
  class Sub extends URL {
    extra() {
      return this.host;
    }
  }
  const s = new Sub("http://h.example/");
  assert(s instanceof Sub && s instanceof URL);
  assertStrictEquals(s.extra(), "h.example");
  assertStrictEquals(errorShape(() => new (URL as unknown as new () => URL)())[0], "TypeError");
  assertStrictEquals(errorShape(() => (URL as unknown as (u: string) => URL)("http://a/"))[0], "TypeError");
});

Deno.test("Request keeps its identity and subclassing", async () => {
  const r = new Request("http://a/x", { method: "POST", body: "hi" });
  assertStrictEquals(r.constructor, Request);
  assert(r instanceof Request);
  assertStrictEquals(await r.text(), "hi");
  const copy = new Request(new Request("http://a/y"));
  assertStrictEquals(copy.url, "http://a/y");
  class Sub extends Request {}
  const s = new Sub("http://a/z");
  assert(s instanceof Sub && s instanceof Request);
  assertStrictEquals(s.url, "http://a/z");
  // Other errors pass through (the texts differ between the runtimes).
  assertStrictEquals(errorShape(() => new Request("http://a/", { headers: { "a b": "x" } }))[0], "TypeError");
});
