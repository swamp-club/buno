// Deno.resolveDns against a DNS server in this process: every record type,
// Deno's exact error texts, TCP fallback, CNAMEs, names and aborts. System
// configuration (resolv.conf, the hosts file) differs per machine, so its
// parsing is tested in test/bun-only/dns.test.ts.

import dgram from "node:dgram";
import net from "node:net";
import { assert, assertEquals } from "./_assert.ts";

type Rr = { type: number; data: number[]; name?: string; class?: number };
interface Answer {
  rcode?: number;
  records?: Rr[];
  authority?: Rr[];
  additional?: Rr[];
  truncated?: boolean;
  /** Changes the finished reply. */
  tamper?: (reply: Uint8Array) => void;
}
/** `undefined`: no reply. */
type Handler = (name: string, type: number, transport: "udp" | "tcp") => Answer | undefined;

const u16 = (n: number) => [n >> 8 & 255, n & 255];
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 0xffff)];
const bytes = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const str = (s: string) => [s.length, ...bytes(s)];
const labels = (...l: string[]) => [...l.flatMap(str), 0];
const name = (s: string) => labels(...s.split(".").filter((l) => l !== ""));

function reply(msg: Uint8Array, answer: Answer, question: Uint8Array): Uint8Array {
  const { records = [], authority = [], additional = [] } = answer;
  const out = new Uint8Array([
    ...msg.subarray(0, 2),
    answer.truncated ? 0x83 : 0x81,
    0x80 | (answer.rcode ?? 0),
    ...u16(1),
    ...u16(records.length),
    ...u16(authority.length),
    ...u16(additional.length),
    ...question,
    ...[...records, ...authority, ...additional].flatMap((r) => [
      ...(r.name === undefined ? [0xc0, 12] : name(r.name)),
      ...u16(r.type),
      ...u16(r.class ?? 1),
      ...u32(60),
      ...u16(r.data.length),
      ...r.data,
    ]),
  ]);
  answer.tamper?.(out);
  return out;
}

function handle(msg: Uint8Array, handler: Handler, transport: "udp" | "tcp"): Uint8Array | undefined {
  let at = 12;
  const parts: string[] = [];
  while (msg[at] !== 0) {
    parts.push(String.fromCharCode(...msg.subarray(at + 1, at + 1 + msg[at]!)));
    at += 1 + msg[at]!;
  }
  const type = msg[at + 1]! << 8 | msg[at + 2]!;
  const answer = handler(parts.join("."), type, transport);
  return answer && reply(msg, answer, msg.subarray(12, at + 5));
}

interface TestServer {
  options: { nameServer: { ipAddr: string; port: number } };
  /** `<transport> <name> <type>` of every query. */
  queries: string[];
  close(): Promise<void>;
}

async function serve(handler: Handler): Promise<TestServer> {
  const queries: string[] = [];
  const logged: Handler = (n, t, transport) => {
    queries.push(`${transport} ${n} ${t}`);
    return handler(n, t, transport);
  };
  const tcp = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk: Uint8Array) => {
      const out = handle(chunk.subarray(2), logged, "tcp");
      if (out) socket.write(new Uint8Array([...u16(out.length), ...out]));
    });
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const { port } = tcp.address() as net.AddressInfo;
  const udp = dgram.createSocket("udp4");
  udp.on("message", (msg, from) => {
    const out = handle(msg, logged, "udp");
    if (out) udp.send(out, from.port, from.address);
  });
  await new Promise<void>((resolve) => udp.bind(port, "127.0.0.1", resolve));
  return {
    options: { nameServer: { ipAddr: "127.0.0.1", port } },
    queries,
    async close() {
      await new Promise<void>((resolve) => udp.close(() => resolve()));
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
    },
  };
}

// deno-lint-ignore no-explicit-any
const resolve = Deno.resolveDns as (query: unknown, type?: unknown, options?: unknown) => Promise<any>;

async function failure(p: Promise<unknown>): Promise<[string, string, unknown]> {
  try {
    await p;
  } catch (err) {
    const e = err as Error & { code?: unknown };
    return [e?.constructor?.name, e?.message, e?.code];
  }
  throw new Error("expected a rejection");
}

const noRecords = (n: string, type = "A") => [
  "NotFound",
  `proto error: no records found for Query { name: Name("${n}"), query_type: ${type}, query_class: IN }`,
  undefined,
];
const timedOut = ["TimedOut", "proto error: request timed out", undefined];

/** Deno's record objects have no prototype, which assertEquals compares. */
const bare = <T extends object>(record: T): T => Object.setPrototypeOf(record, null);

const DATA: Record<number, number[][]> = {
  1: [[10, 0, 0, 2], [10, 0, 0, 1]],
  28: [
    [0x20, 1, 0xd, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    [...Array(10).fill(0), 255, 255, 1, 2, 3, 4],
    [0x20, 1, 0xd, 0xb8, 0, 0, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
    Array(16).fill(0),
  ],
  65305: [name("aname.test")],
  257: [
    [0, ...str("ISSUE"), ...bytes("ca.test; a=b")],
    [128, ...str("iodef"), ...bytes("mailto:a@b.test")],
    [0, ...str("issue")],
  ],
  5: [name("target.test"), labels("xn--bcher-kva", "test"), labels("a b", "te.st"), labels("UP"), labels("\xe9\x01", "\\x")],
  15: [[...u16(20), ...name("mx2.test")], [...u16(10), ...name("mx1.test")]],
  35: [[...u16(100), ...u16(10), ...str("S"), ...str("SIP+D2U"), ...str("!^.*$!x\\1!"), ...name("_sip._udp.test")]],
  2: [name("ns1.test"), [0]],
  12: [name("ptr.test")],
  6: [
    [...name("ns.test"), ...name("host.test"), ...u32(2024010101), ...u32(7200), ...u32(3600), ...u32(1209600), ...u32(300)],
    [0, 0, ...Array(20).fill(255)],
  ],
  33: [[...u16(1), ...u16(2), ...u16(443), ...name("srv.test")]],
  16: [[...str("a"), ...str("b")], str("h\xc3\xa9"), [2, 0xff, 0x41], [0]],
};

Deno.test("resolveDns: every record type", async () => {
  const server = await serve((_, type) => ({ records: (DATA[type] ?? []).map((data) => ({ type, data })) }));
  const q = (type: string) => resolve("rec.test", type, server.options);
  try {
    assertEquals(await q("A"), ["10.0.0.2", "10.0.0.1"]);
    assertEquals(await q("AAAA"), ["2001:db8::1", "::ffff:1.2.3.4", "2001:db8:0:1:1:1:1:1", "::"]);
    assertEquals(await q("ANAME"), ["aname.test."]);
    assertEquals(await q("CAA"), [
      bare({ critical: false, tag: "issue", value: "ca.test; a=b" }),
      bare({ critical: true, tag: "iodef", value: "mailto:a@b.test" }),
      bare({ critical: false, tag: "issue", value: "" }),
    ]);
    assertEquals(await q("CNAME"), ["target.test.", "bücher.test.", "a\\040b.te\\.st.", "UP.", "\\351\\001.\\\\x."]);
    assertEquals(await q("MX"), [bare({ preference: 20, exchange: "mx2.test." }), bare({ preference: 10, exchange: "mx1.test." })]);
    assertEquals(await q("NAPTR"), [bare({
      order: 100,
      preference: 10,
      flags: "S",
      services: "SIP+D2U",
      regexp: "!^.*$!x\\1!",
      replacement: "_sip._udp.test.",
    })]);
    assertEquals(await q("NS"), ["ns1.test.", "."]);
    assertEquals(await q("PTR"), ["ptr.test."]);
    const soa = await q("SOA");
    assertEquals(Object.keys(soa[0]), ["mname", "rname", "serial", "refresh", "retry", "expire", "minimum"]);
    assertEquals(soa, [
      bare({ mname: "ns.test.", rname: "host.test.", serial: 2024010101, refresh: 7200, retry: 3600, expire: 1209600, minimum: 300 }),
      bare({ mname: ".", rname: ".", serial: 4294967295, refresh: -1, retry: -1, expire: -1, minimum: 4294967295 }),
    ]);
    assertEquals(await q("SRV"), [bare({ priority: 1, weight: 2, port: 443, target: "srv.test." })]);
    assertEquals(await q("TXT"), [["a", "b"], ["hÃ©"], ["ÿA"], [""]], "one character per byte");
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: replies without records are NotFound", async () => {
  const rcodes: Record<string, number> = { empty: 0, formerr: 1, servfail: 2, nx: 3, refused: 5 };
  const server = await serve((n) =>
    n === "other.test"
      ? { records: [{ type: 1, data: [10, 0, 0, 1], name: "unrelated.test" }] }
      : { rcode: rcodes[n.split(".")[0]!] }
  );
  try {
    for (const host of [...Object.keys(rcodes), "other"]) {
      assertEquals(await failure(resolve(`${host}.test`, "A", server.options)), noRecords(`${host}.test.`));
    }
    assertEquals(await failure(resolve("nx.test", "MX", server.options)), noRecords("nx.test.", "MX"));
    assertEquals(server.queries.length, 7, "an answer without records is not asked for again");
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: which records of a reply count", async () => {
  const a = (n: number, more: Partial<Rr> = {}): Rr => ({ type: 1, data: [10, 0, 0, n], ...more });
  const ns = (target: string): Rr => ({ type: 2, data: name(target) });
  const replies: Record<string, Answer> = {
    "referral.test": { authority: [ns("ns1.test"), ns("ns2.test")], additional: [a(1, { name: "ns1.test" })] },
    "sections.test": { records: [ns("a.test")], authority: [ns("b.test")], additional: [ns("c.test")] },
    "nx.test": { rcode: 3, records: [a(1)] },
    "fail.test": { rcode: 2, records: [a(1)] },
    "class.test": { records: [a(1, { class: 3 }), a(2)] },
    "nodata.test": { records: [a(1, { data: [] }), a(2)] },
    "nodata-only.test": { records: [{ type: 16, data: [] }] },
    "any.test": { records: [a(1), { type: 43, data: [0, 1, 8, 2, 7] }, { type: 16, data: str("t") }] },
  };
  const server = await serve((n) => replies[n]);
  const q = (n: string, type: string) => resolve(n, type, server.options);
  try {
    assertEquals(await q("referral.test", "NS"), ["ns1.test.", "ns2.test."]);
    assertEquals(await q("sections.test", "NS"), ["a.test.", "c.test.", "b.test."]);
    assertEquals(await failure(q("referral.test", "A")), noRecords("referral.test."));
    assertEquals(await q("nx.test", "A"), ["10.0.0.1"]);
    assertEquals(await failure(q("fail.test", "A")), noRecords("fail.test."));
    assertEquals(await q("class.test", "A"), ["10.0.0.2"]);
    assertEquals(await q("nodata.test", "A"), ["10.0.0.2"]);
    assertEquals(await q("nodata-only.test", "TXT"), []);
    assertEquals(await q("any.test", "ANY"), ["10.0.0.1", ["t"]]);
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: a truncated reply is fetched over TCP", async () => {
  // The flag on the TCP reply too: what it holds is all there is.
  const server = await serve((n, type, transport) =>
    transport === "udp"
      ? { truncated: true }
      : { truncated: n === "still.test", records: [1, 2, 3].map((n) => ({ type, data: [10, 0, 0, n] })) }
  );
  try {
    assertEquals(await resolve("big.test", "A", server.options), ["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
    assertEquals(server.queries, ["udp big.test 1", "tcp big.test 1"]);
    assertEquals(await resolve("still.test", "A", server.options), ["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: follows CNAMEs, within a reply and across queries", async () => {
  const cname = (from: string, to: string): Rr => ({ type: 5, data: name(to), name: from });
  const a = (n: string): Rr => ({ type: 1, data: [10, 0, 0, 1], name: n });
  const server = await serve((n) => {
    if (n === "full.test") return { records: [cname(n, "mid.test"), cname("mid.test", "end.test"), a("end.test")] };
    if (n === "part.test") return { records: [cname(n, "end.test")] };
    if (n === "loop.test") return { records: [cname(n, n)] };
    if (n === "nx.test") return { rcode: 3, records: [cname(n, "gone.test")] };
    if (n === "gone.test") return { rcode: 3 };
    if (n === "local.test") return { records: [cname(n, "x.localhost")] };
    if (n === "never.test") return { records: [cname(n, "x.invalid")] };
    if (n === "upper-local.test") return { records: [cname(n, "x.LOCALHOST")] };
    if (n === "upper-never.test") return { records: [cname(n, "x.INVALID")] };
    if (n === "upper-ptr.test") return { records: [cname(n, "1.0.0.127.IN-ADDR.ARPA")] };
    return { records: [a(n)] };
  });
  try {
    assertEquals(await resolve("full.test", "A", server.options), ["10.0.0.1"]);
    assertEquals(await resolve("full.test", "CNAME", server.options), ["mid.test.", "end.test."]);
    assertEquals(await resolve("part.test", "CNAME", server.options), ["end.test."]);
    server.queries.length = 0;
    assertEquals(await resolve("part.test", "A", server.options), ["10.0.0.1"]);
    assertEquals(server.queries, ["udp part.test 1", "udp end.test 1"]);
    server.queries.length = 0;
    assertEquals(await failure(resolve("loop.test", "A", server.options)), noRecords("loop.test."));
    assertEquals(server.queries.length, 8, "a chain ends after 8 queries");
    assertEquals(await failure(resolve("nx.test", "A", server.options)), noRecords("gone.test."), "names the last name asked for");
    assertEquals(await resolve("nx.test", "CNAME", server.options), ["gone.test."]);
    server.queries.length = 0;
    assertEquals(await resolve("local.test", "A", server.options), ["127.0.0.1"]);
    assertEquals(await failure(resolve("never.test", "A", server.options)), noRecords("x.invalid."));
    assertEquals(server.queries, ["udp local.test 1", "udp never.test 1"], "a target no server may be asked for");
    server.queries.length = 0;
    assertEquals(await resolve("upper-local.test", "A", server.options), ["127.0.0.1"]);
    assertEquals(await failure(resolve("upper-never.test", "A", server.options)), noRecords("x.INVALID."));
    assertEquals(await resolve("upper-ptr.test", "PTR", server.options), ["localhost."]);
    assertEquals(server.queries.length, 3, "in any case");
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: query names", async () => {
  const server = await serve((_, type) => ({ records: [{ type, data: [10, 0, 0, 1] }] }));
  const sent = async (query: string) => {
    server.queries.length = 0;
    await resolve(query, "A", server.options);
    return server.queries.map((q) => q.split(" ")[1]);
  };
  try {
    assertEquals(await sent("rec.test"), ["rec.test"]);
    assertEquals(await sent("rec.test."), ["rec.test"]);
    assertEquals(await sent("rec"), ["rec"], "a name server given by the caller has no search list");
    assertEquals(await sent("ReC.Test"), ["rec.test"]);
    assertEquals(await sent("bücher.test"), ["xn--bcher-kva.test"]);
    assertEquals(await sent("_a.b.test"), ["_a.b.test"]);
    assertEquals(await sent("*.test"), ["*.test"]);
    assertEquals(await sent("10.1.2.3"), ["10.1.2.3"], "an address is a name like any other");
    assertEquals(await sent(""), [""], "the root");
    server.queries.length = 0;
    for (const bad of ["a..b", "..", "a b.test", " a.test", "a@b.test", "a_b.test", "-a.test", "*a.test", "xn--a", `${"a".repeat(64)}.test`]) {
      assertEquals(await failure(resolve(bad, "A", server.options)), ["TypeError", `Invalid DNS query name: '${bad}'`, undefined]);
    }
    assertEquals(await resolve("x.localhost", "A", server.options), ["127.0.0.1"]);
    assertEquals(await resolve("x.localhost", "AAAA", server.options), ["::1"]);
    assertEquals(await resolve("2.0.0.127.in-addr.arpa", "PTR", server.options), ["localhost."]);
    assertEquals(await failure(resolve("x.invalid", "A", server.options)), noRecords("x.invalid."));
    assertEquals(server.queries, [], "none of these reaches the server");
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: invalid arguments", async () => {
  const server = await serve((_, type) => ({ records: [{ type, data: [0, 1, 0] }] }));
  const { ipAddr, port } = server.options.nameServer;
  const q = (type: unknown, options: unknown = server.options) => failure(resolve("rec.test", type, options));
  try {
    const [ctor, message] = await q("FOO");
    assertEquals(ctor, "TypeError");
    assert(message.startsWith("unknown variant `FOO`, expected one of `A`, `AAAA`, `ANAME`, `ANY`, "), message);
    assert(message.endsWith("`TSIG`, `TXT`, `Unknown`, `ZERO`"), message);
    assertEquals(await q(undefined), ["TypeError", "serde_v8 error: invalid type; expected: enum, got: undefined", undefined]);
    assertEquals(await q("HTTPS"), ["NotSupported", "Provided record type is not supported", undefined]);
    for (const bad of ["nope", "", "127.1", "[::1]", "fe80::1%lo", undefined]) {
      assertEquals(await q("A", { nameServer: { ipAddr: bad } }), ["Error", "invalid IP address syntax", undefined]);
    }
    assertEquals(await q("A", { nameServer: { ipAddr, port: String(port) } }), [
      "TypeError",
      "expected type `v8::data::Number`, got `v8::data::Value`",
      undefined,
    ]);
    assertEquals(await q("A", 5), ["TypeError", "expected type `v8::data::Object`, got `v8::data::Value`", undefined]);
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: abort signals", async () => {
  const server = await serve(() => undefined);
  try {
    const aborted = AbortSignal.abort();
    const early = await resolve("drop.test", "A", { ...server.options, signal: aborted }).catch((err) => err);
    assert(early === aborted.reason, "rejects with the signal's reason");
    assertEquals(server.queries, []);

    // Also when the answer, or the failure, needs no server.
    for (const [host, type] of [["localhost", "A"], ["x.invalid", "A"], ["a..b", "A"], ["drop.test", "FOO"]]) {
      const local = new AbortController();
      const outcome = resolve(host, type, { ...server.options, signal: local.signal }).catch((err) => err);
      local.abort();
      assert(await outcome === local.signal.reason, `${host} ${type}`);
    }
    assertEquals(server.queries, []);

    const controller = new AbortController();
    const reason = new Error("mine");
    const pending = resolve("drop.test", "A", { ...server.options, signal: controller.signal }).catch((err) => err);
    while (server.queries.length === 0) await new Promise((r) => setTimeout(r, 5));
    controller.abort(reason);
    assert(await pending === reason, "rejects with the signal's reason");
  } finally {
    await server.close();
  }
});

Deno.test("resolveDns: times out after three tries of five seconds", async () => {
  const other = await serve(() => undefined);
  await other.close(); // its port is now closed
  const server = await serve((n, type) => {
    if (n === "drop.test") return undefined;
    const good = { records: [{ type, data: [10, 0, 0, 1] }] };
    if (n === "id.test") return { ...good, tamper: (r) => (r[0]! ^= 1) };
    return { records: [{ type, data: [10, 0] }] }; // short.test: malformed
  });
  try {
    const start = Date.now();
    // Together, so the test takes 15 s and not 60.
    const results = await Promise.all([
      ...["drop.test", "id.test", "short.test"].map((n) => failure(resolve(n, "A", server.options))),
      failure(resolve("closed.test", "A", other.options)),
    ]);
    const seconds = (Date.now() - start) / 1000;
    for (const result of results) assertEquals(result, timedOut);
    assert(seconds > 14 && seconds < 25, `took ${seconds} s`);
    assertEquals(server.queries.length, 9);
  } finally {
    await server.close();
  }
});
