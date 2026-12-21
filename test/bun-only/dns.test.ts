import { describe, expect, test } from "bun:test";
import dgram from "node:dgram";
import { askServers, candidateNames, hostsRecords, parseResolvConf } from "../../src/net/dns.ts";
import { decodeReply, encodeQuery, formatName, MalformedMessage, type Name, parseName, RECORD_TYPES, sameName } from "../../src/net/dns_wire.ts";

const nameOf = (text: string): Name => parseName(text)!.name;

/** A reply to `a.test` whose answer section is `answers`. */
function message(answers: number[], count = 1): Uint8Array {
  const query = encodeQuery(7, ["a", "test"], RECORD_TYPES.A);
  const question = query.subarray(12, 12 + 8 + 4);
  return Uint8Array.from([0, 7, 0x81, 0x80, 0, 1, 0, count, 0, 0, 0, 0, ...question, ...answers]);
}
const record = (type: number, data: number[], length = data.length) => [0xc0, 12, 0, type, 0, 1, 0, 0, 0, 60, 0, length, ...data];

describe("decodeReply", () => {
  test("round-trips a question and reads compressed names", () => {
    const reply = decodeReply(message(record(RECORD_TYPES.CNAME, [1, 0x62, 0xc0, 14])));
    expect(reply).toMatchObject({ id: 7, rcode: 0, truncated: false, question: { name: ["a", "test"], type: 1 } });
    expect(reply.answers).toEqual([{ name: ["a", "test"], type: 5, data: "b.test.", target: ["b", "test"] }]);
  });

  test("every truncation of a message throws, and none hangs", () => {
    const full = message([...record(1, [10, 0, 0, 1]), ...record(15, [0, 1, 2, 0x6d, 0x78, 0xc0, 14])], 2);
    expect(decodeReply(full).answers).toHaveLength(2);
    for (let n = 0; n < full.length; n++) expect(() => decodeReply(full.slice(0, n))).toThrow(MalformedMessage);
  });

  test("compression pointers must go backwards", () => {
    const at = message([]).length;
    for (const target of [at + 12, at + 14, 0x3fff]) { // itself, further on, past the end
      expect(() => decodeReply(message(record(5, [0xc0 | target >> 8, target & 255])))).toThrow(MalformedMessage);
    }
  });

  test("rejects data of the wrong length, bad label types, overlong names and queries", () => {
    expect(() => decodeReply(message(record(1, [10, 0, 0])))).toThrow(MalformedMessage);
    expect(() => decodeReply(message(record(1, [10, 0, 0, 1, 9])))).toThrow(MalformedMessage);
    expect(() => decodeReply(message(record(16, [5, 1])))).toThrow(MalformedMessage);
    expect(() => decodeReply(message(record(5, [0x80, 0])))).toThrow(MalformedMessage);
    const long = Array.from({ length: 100 }, () => [2, 0x61, 0x61]).flat();
    expect(() => decodeReply(message([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 1, 45, ...long, 0]))).toThrow("name too long");
    expect(() => decodeReply(encodeQuery(1, ["a"], 1))).toThrow("not a reply");
  });

  test("random bytes either decode or throw MalformedMessage", () => {
    for (let i = 0; i < 5000; i++) {
      const bytes = crypto.getRandomValues(new Uint8Array(60));
      bytes.set([0, 7, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
      try {
        decodeReply(bytes);
      } catch (err) {
        expect(err).toBeInstanceOf(MalformedMessage);
      }
    }
  });
});

test("names: escapes, case and length", () => {
  expect(nameOf("a\\.b.c")).toEqual(["a.b", "c"]);
  expect(formatName(nameOf("a\\.b.c"))).toBe("a\\.b.c.");
  expect(nameOf("_Ab.Cd")).toEqual(["_Ab", "cd"]);
  expect(sameName(["A"], ["a"])).toBe(true);
  expect(sameName(["a", "b"], ["a.b"])).toBe(false);
  expect(parseName("a.")).toEqual({ name: ["a"], absolute: true });
  expect(parseName(Array(4).fill("a".repeat(63)).join("."))).toBeUndefined();
});

describe("parseResolvConf", () => {
  test("servers, options, comments and unknown lines", () => {
    const config = parseResolvConf(
      "# comment\nnameserver 10.0.0.1 # x\nnameserver fe80::1%eth0\nnameserver bad\nnameserver\nfoo bar\n" +
        "options ndots:2 timeout:1 attempts:4 edns0 trust-ad ndots:x\r\n",
    );
    expect(config.servers).toEqual([{ address: "10.0.0.1", port: 53 }, { address: "fe80::1%eth0", port: 53 }]);
    expect(config).toMatchObject({ ndots: 2, timeoutMs: 1000, attempts: 4, search: [] });
    expect(parseResolvConf("options timeout:3000000").timeoutMs).toBe(2 ** 31 - 1); // the longest a timer takes
    expect(parseResolvConf("")).toEqual({ servers: [], search: [], ndots: 1, timeoutMs: 5000, attempts: 2 });
  });

  test("search and domain, as measured on Deno 2.9.9", () => {
    const search = (text: string, host?: string) => parseResolvConf(text, host).search.map(formatName);
    expect(search("search a.test b.test")).toEqual(["a.test.", "b.test."]);
    expect(search("search a.test\nsearch b.test")).toEqual(["b.test."]);
    expect(search("domain d.test\nsearch a.test")).toEqual(["d.test.", "a.test."]);
    expect(search("search a.test\ndomain d.test")).toEqual(["d.test."]);
    expect(search("search a.test", "me.h.test")).toEqual(["h.test.", "a.test."]);
    expect(search("domain d.test", "me.h.test")).toEqual(["d.test."]);
    expect(search("search a.test", "me")).toEqual(["a.test."]);
    expect(search("search my_corp.test a@b.test")).toEqual(["my_corp.test."]);
    expect(search("domain my_corp.test")).toEqual(["my_corp.test."]);
  });

  test("candidate names follow ndots", () => {
    const names = (text: string, conf: string) => {
      const { name, absolute } = parseName(text)!;
      return candidateNames(name, absolute, parseResolvConf(conf)).map(formatName);
    };
    expect(names("host", "search s.test")).toEqual(["host.s.test.", "host."]);
    expect(names("a.b", "search s.test")).toEqual(["a.b.", "a.b.s.test."]);
    expect(names("a.b", "search s.test\noptions ndots:2")).toEqual(["a.b.s.test.", "a.b."]);
    expect(names("host.", "search s.test")).toEqual(["host."]);
    expect(names("localhost", "search s.test")).toEqual(["localhost.", "localhost.s.test."]);
    const long = `${"a.".repeat(122)}aa`; // 246 characters: room for `.b.test`, not for `.bc.test`
    expect(names(long, "search bc.test b.test")).toEqual([`${long}.`, `${long}.b.test.`]);
  });
});

test("hosts file records", () => {
  const hosts = "10.0.0.1 one.test alias # two.test\n10.0.0.2\tone.test\nfd00::1 one.test\nbad one.test\n\n" +
    "FE80:0:0:0::ABCD v6.test\n::1.2.3.4 v6.test\n::ffff:1.2.3.4 v6.test\n10.0.0.3 My_Host.test\n";
  const find = (name: string, type: keyof typeof RECORD_TYPES) => hostsRecords(hosts, nameOf(name), RECORD_TYPES[type]);
  expect(find("ONE.test", "A")).toEqual(["10.0.0.1", "10.0.0.2"]);
  expect(find("one.test", "AAAA")).toEqual(["fd00::1"]);
  expect(find("v6.test", "AAAA")).toEqual(["fe80::abcd", "::102:304", "::ffff:1.2.3.4"]);
  expect(find("3.0.0.10.in-addr.arpa", "PTR")).toEqual(["my_host.test."]);
  expect(find("one.test", "TXT")).toEqual([]);
  expect(find("two.test", "A")).toEqual([]);
  expect(find("1.0.0.10.in-addr.arpa", "PTR")).toEqual(["one.test.", "alias."]);
  expect(find(`1.${"0.".repeat(29)}d.f.ip6.arpa`, "PTR")).toEqual(["one.test."]);
});

describe("askServers, as measured on Deno 2.9.9", () => {
  // Differential tests cannot give Deno two servers without changing resolv.conf.
  const SOA = [0, 0, ...Array(20).fill(1)];

  /** Asks a server that sends `first` at once, and one that sends an A record later. */
  async function ask(first: { rcode?: number; authority?: number[] }): Promise<string> {
    const sockets: dgram.Socket[] = [];
    const listen = async (build: (msg: Uint8Array) => Uint8Array, delay: number) => {
      const socket = dgram.createSocket("udp4");
      sockets.push(socket);
      socket.on("message", (msg, from) => {
        setTimeout(() => {
          if (sockets.length > 0) socket.send(build(msg), from.port, from.address);
        }, delay);
      });
      await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
      return { address: "127.0.0.1", port: socket.address().port };
    };
    const { rcode = 0, authority = [] } = first;
    const count = authority.length > 0 ? 1 : 0;
    const done = new AbortController();
    try {
      const question = (msg: Uint8Array) => msg.subarray(12, 12 + 8 + 4);
      const servers = [
        await listen((m) => Uint8Array.from([m[0]!, m[1]!, 0x81, 0x80 | rcode, 0, 1, 0, 0, 0, count, 0, 0, ...question(m), ...authority]), 0),
        await listen((m) => Uint8Array.from([m[0]!, m[1]!, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0, ...question(m), ...record(1, [10, 0, 0, 2])]), 100),
      ];
      const reply = await askServers(servers, { name: ["a", "test"], type: RECORD_TYPES.A, timeoutMs: 3000, done: done.signal });
      return reply.answers.length > 0 ? "second" : "first";
    } finally {
      done.abort();
      for (const socket of sockets.splice(0)) socket.close();
    }
  }

  test("a reply without records waits for the other server", async () => {
    for (const rcode of [0, 2, 3, 5]) expect(await ask({ rcode })).toBe("second");
    expect(await ask({ rcode: 3, authority: record(RECORD_TYPES.SOA, []) })).toBe("second"); // an SOA without data
  });

  test("one with an SOA or NS record in its authority section decides at once", async () => {
    for (const rcode of [0, 2, 3, 5]) expect(await ask({ rcode, authority: record(RECORD_TYPES.SOA, SOA) })).toBe("first");
    expect(await ask({ authority: record(RECORD_TYPES.NS, [1, 0x6e, 0]) })).toBe("first");
  });
});
