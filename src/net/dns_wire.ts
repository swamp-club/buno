/**
 * DNS messages (RFC 1035) for `Deno.resolveDns`: names, queries, and the
 * records Deno supports, decoded to Deno's shapes. Pure functions; the
 * sockets are in ./dns.ts.
 *
 * Text forms are those of Deno's resolver (hickory), measured on 2.9.9:
 * - Names end in a dot. A label's bytes outside letters, digits, `-`, `_`
 *   (and a leading `*`) are escaped: `\.` for printable ones, else `\351`
 *   (octal). An `xn--` label is shown decoded (`bücher.test.`).
 * - TXT strings hold one character per byte; CAA and NAPTR text is UTF-8.
 * - A record whose data does not fit its declared length makes the whole
 *   message malformed, in any section. A record without any data is allowed,
 *   and has no value.
 */

import type * as url from "node:url";

// Required, not imported, for the same reason as in ./tcp.ts.
const { domainToASCII, domainToUnicode } = require("node:url") as typeof url;

/** Every record type name Deno's op accepts, in its order, with its code. */
export const RECORD_TYPES = {
  A: 1,
  AAAA: 28,
  ANAME: 65305,
  ANY: 255,
  AXFR: 252,
  CAA: 257,
  CDS: 59,
  CDNSKEY: 60,
  CERT: 37,
  CNAME: 5,
  CSYNC: 62,
  DNSKEY: 48,
  DS: 43,
  HINFO: 13,
  HTTPS: 65,
  IXFR: 251,
  KEY: 25,
  MX: 15,
  NAPTR: 35,
  NS: 2,
  NSEC: 47,
  NSEC3: 50,
  NSEC3PARAM: 51,
  NULL: 10,
  OPENPGPKEY: 61,
  OPT: 41,
  PTR: 12,
  RRSIG: 46,
  SIG: 24,
  SOA: 6,
  SRV: 33,
  SSHFP: 44,
  SVCB: 64,
  TLSA: 52,
  TSIG: 250,
  TXT: 16,
  Unknown: -1,
  ZERO: 0,
} as const;

const CLASS_IN = 1;
const MAX_LABEL = 63;
export const MAX_NAME = 255;
/** The UDP payload size offered through EDNS. */
const UDP_PAYLOAD = 1232;

/** A name as its labels, each a string of one character per byte. The root has none. */
export type Name = readonly string[];

export interface DnsRecord {
  name: Name;
  type: number;
  /** Deno's value for the record; `undefined` for a type Deno does not decode, `null` for a record without data. */
  data: unknown;
  /** The target of a CNAME. */
  target?: Name;
}

export interface DnsReply {
  id: number;
  truncated: boolean;
  rcode: number;
  question: { name: Name; type: number } | undefined;
  /** Records of class IN. */
  answers: DnsRecord[];
  /** Records of class IN in the additional section, then the authority section: Deno's order. */
  others: DnsRecord[];
  /** Whether the authority section says which zone the reply is about: it has an SOA or NS record. */
  hasZone: boolean;
}

/** Thrown for a message that cannot be decoded. */
export class MalformedMessage extends Error {}

// ---------------------------------------------------------------------------
// Names.

/** Bytes a name takes in a message: a length byte per label, and the root. */
export function wireLength(name: Name): number {
  return name.reduce((n, label) => n + 1 + label.length, 1);
}

/** One label of a query as Deno encodes it, or `undefined` when it is not valid. */
function encodeLabel(label: string): string | undefined {
  if (label === "*") return label;
  let ascii = label;
  if (label.startsWith("_")) {
    // Service labels (`_acme-challenge`) skip IDNA, and keep their case.
    if (!/^[\w.-]+$/.test(label)) return undefined;
  } else {
    if (/[^A-Za-z0-9.\x80-\uffff-]/.test(label)) return undefined;
    // The suffix keeps a numeric label from being read as an IPv4 address.
    if (!/^[\x00-\x7f]*$/.test(label) || /^xn--/i.test(label)) ascii = domainToASCII(`${label}.a`).slice(0, -2);
    if (!/^[A-Za-z0-9.][A-Za-z0-9.-]*$/.test(ascii)) return undefined;
    ascii = ascii.toLowerCase();
  }
  return ascii.length <= MAX_LABEL ? ascii : undefined;
}

/**
 * Parses a query name. `\.` puts a dot inside a label and `\101` is a byte in
 * octal, as in Deno. Returns `undefined` for a name Deno rejects.
 */
export function parseName(text: string): { name: Name; absolute: boolean } | undefined {
  if (text === "" || text === ".") return { name: [], absolute: text === "." };
  const labels: string[] = [];
  let label = "";
  let absolute = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    absolute = false;
    if (c === ".") {
      if (label === "") return undefined;
      labels.push(label);
      label = "";
      absolute = true;
    } else if (c === "\\") {
      const octal = /^[0-3][0-7]{2}/.exec(text.slice(i + 1, i + 4))?.[0];
      if (octal) label += String.fromCharCode(parseInt(octal, 8));
      else label += text[i + 1] ?? "";
      i += octal ? 3 : 1;
    } else {
      label += c;
    }
  }
  if (label !== "") labels.push(label);
  const name: string[] = [];
  for (const l of labels) {
    const encoded = encodeLabel(l);
    if (!encoded) return undefined;
    name.push(encoded);
  }
  return wireLength(name) <= MAX_NAME ? { name, absolute } : undefined;
}

function formatLabel(label: string): string {
  if (label.startsWith("xn--")) {
    const unicode = domainToUnicode(label);
    if (unicode) return unicode;
  }
  return label.replace(/[^A-Za-z0-9_-]/g, (c, i: number) => {
    if (c === "*" && i === 0) return c;
    const code = c.charCodeAt(0);
    return code > 0x20 && code < 0x7f ? `\\${c}` : `\\${code.toString(8).padStart(3, "0")}`;
  }).replace(/^-/, "\\-");
}

/**
 * Parses a name of resolv.conf or the hosts file. Deno is less strict there:
 * an ASCII name may also have `_` anywhere, and start with `*`.
 */
export function parseConfigName(text: string): Name | undefined {
  const strict = parseName(text);
  if (strict) return strict.name;
  const name = text.replace(/\.$/, "").split(".");
  const valid = name.every((l) => l.length <= MAX_LABEL && /^[A-Za-z0-9_*][A-Za-z0-9_-]*$/.test(l));
  return valid && wireLength(name) <= MAX_NAME ? name : undefined;
}

/** A name as Deno prints it, with the trailing dot. */
export function formatName(name: Name): string {
  return name.length === 0 ? "." : name.map((l) => `${formatLabel(l)}.`).join("");
}

/** Names compare without regard to ASCII case. */
export function sameName(a: Name, b: Name): boolean {
  return a.length === b.length && a.every((l, i) => l.toLowerCase() === b[i]!.toLowerCase());
}

// ---------------------------------------------------------------------------
// Queries.

export function encodeQuery(id: number, name: Name, type: number): Buffer {
  const out = Buffer.alloc(12 + wireLength(name) + 4 + 11);
  out.writeUInt16BE(id, 0);
  out.writeUInt16BE(0x0100, 2); // recursion desired
  out.writeUInt16BE(1, 4); // one question
  out.writeUInt16BE(1, 10); // one additional record (OPT)
  let at = 12;
  for (const label of name) {
    out[at++] = label.length;
    at += out.write(label, at, "latin1");
  }
  at++; // the root
  at = out.writeUInt16BE(type, at);
  at = out.writeUInt16BE(CLASS_IN, at);
  // EDNS (RFC 6891): the root, OPT, the payload size, and zero flags and data.
  at = out.writeUInt16BE(RECORD_TYPES.OPT, at + 1);
  out.writeUInt16BE(UDP_PAYLOAD, at);
  return out;
}

// ---------------------------------------------------------------------------
// Replies.

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Reads within `[at, end)` of a message; reading past the end throws. */
class Reader {
  constructor(readonly msg: Uint8Array, public at: number, readonly end: number) {}

  bytes(n: number): Uint8Array {
    if (this.at + n > this.end) throw new MalformedMessage("unexpected end of input");
    return this.msg.subarray(this.at, this.at += n);
  }
  rest(): Uint8Array {
    return this.bytes(this.end - this.at);
  }
  u8(): number {
    return this.bytes(1)[0]!;
  }
  u16(): number {
    const b = this.bytes(2);
    return b[0]! << 8 | b[1]!;
  }
  i32(): number {
    return this.u16() << 16 | this.u16();
  }
  u32(): number {
    return this.i32() >>> 0;
  }
  /** A length byte and that many bytes. */
  string(): Uint8Array {
    return this.bytes(this.u8());
  }

  /** A possibly compressed name. Pointers must go backwards, so this ends. */
  name(): Name {
    const labels: string[] = [];
    let size = 1;
    let at = this.at;
    let end = this.end;
    let resume: number | undefined;
    let limit = this.at;
    for (;;) {
      if (at >= end) throw new MalformedMessage("unexpected end of input");
      const len = this.msg[at]!;
      if ((len & 0xc0) === 0xc0) {
        if (at + 1 >= end) throw new MalformedMessage("unexpected end of input");
        const target = (len & 0x3f) << 8 | this.msg[at + 1]!;
        if (target >= limit) throw new MalformedMessage("compression pointer does not go backwards");
        resume ??= at + 2;
        at = limit = target;
        end = this.msg.length;
        continue;
      }
      if (len > MAX_LABEL) throw new MalformedMessage("unknown label type");
      at++;
      if (len === 0) break;
      if (at + len > end) throw new MalformedMessage("unexpected end of input");
      if ((size += 1 + len) > MAX_NAME) throw new MalformedMessage("name too long");
      labels.push(latin1(this.msg.subarray(at, at + len)));
      at += len;
    }
    this.at = resume ?? at;
    return labels;
  }
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

/** An IPv6 address as Rust prints it: RFC 5952, with IPv4-mapped addresses dotted. */
export function formatIPv6(b: Uint8Array): string {
  const groups = Array.from({ length: 8 }, (_, i) => b[2 * i]! << 8 | b[2 * i + 1]!);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return `::ffff:${b.subarray(12).join(".")}`;
  let start = 0;
  let length = 0;
  for (let i = 0; i < 8; i++) {
    let n = 0;
    while (i + n < 8 && groups[i + n] === 0) n++;
    if (n > length) [start, length] = [i, n];
  }
  const hex = (g: number[]) => g.map((n) => n.toString(16)).join(":");
  return length < 2 ? hex(groups) : `${hex(groups.slice(0, start))}::${hex(groups.slice(start + length))}`;
}

/** CAA property tags Deno knows are printed in lower case; others as sent. */
const CAA_TAGS = new Set(["issue", "issuewild", "iodef"]);

/** Deno's record objects have no prototype. */
function bare<T extends object>(record: T): T {
  return Object.setPrototypeOf(record, null);
}

/** The types `readData` has a value for. */
const DECODED_TYPES: ReadonlySet<number> = new Set(
  (["A", "AAAA", "ANAME", "CAA", "CNAME", "MX", "NAPTR", "NS", "PTR", "SOA", "SRV", "TXT"] as const).map((t) => RECORD_TYPES[t]),
);

/** Decodes record data. Key order is Deno's. */
function readData(type: number, r: Reader): unknown {
  switch (type) {
    case RECORD_TYPES.A:
      return r.bytes(4).join(".");
    case RECORD_TYPES.AAAA:
      return formatIPv6(r.bytes(16));
    case RECORD_TYPES.ANAME:
    case RECORD_TYPES.CNAME:
    case RECORD_TYPES.NS:
    case RECORD_TYPES.PTR:
      return formatName(r.name());
    case RECORD_TYPES.CAA: {
      const critical = (r.u8() & 0x80) !== 0;
      const tag = utf8.decode(r.string());
      const known = tag.toLowerCase();
      return bare({ critical, tag: CAA_TAGS.has(known) ? known : tag, value: utf8.decode(r.rest()) });
    }
    case RECORD_TYPES.MX:
      return bare({ preference: r.u16(), exchange: formatName(r.name()) });
    case RECORD_TYPES.NAPTR:
      return bare({
        order: r.u16(),
        preference: r.u16(),
        flags: utf8.decode(r.string()),
        services: utf8.decode(r.string()),
        regexp: utf8.decode(r.string()),
        replacement: formatName(r.name()),
      });
    case RECORD_TYPES.SOA:
      return bare({
        mname: formatName(r.name()),
        rname: formatName(r.name()),
        serial: r.u32(),
        refresh: r.i32(),
        retry: r.i32(),
        expire: r.i32(),
        minimum: r.u32(),
      });
    case RECORD_TYPES.SRV:
      return bare({ priority: r.u16(), weight: r.u16(), port: r.u16(), target: formatName(r.name()) });
    case RECORD_TYPES.TXT: {
      const strings: string[] = [];
      while (r.at < r.end) strings.push(latin1(r.string()));
      return strings;
    }
    default:
      r.rest();
      return undefined;
  }
}

/** Decodes `count` records, and adds those of class IN to `into`. Throws `MalformedMessage`. */
function readRecords(r: Reader, count: number, into: DnsRecord[]): void {
  for (let i = 0; i < count; i++) {
    const name = r.name();
    const type = r.u16();
    const recordClass = r.u16();
    r.bytes(4); // TTL
    const length = r.u16();
    const start = r.at;
    r.bytes(length);
    const record: DnsRecord = { name, type, data: null };
    if (length > 0 || !DECODED_TYPES.has(type)) {
      const data = new Reader(r.msg, start, start + length);
      record.data = readData(type, data);
      if (data.at !== data.end) throw new MalformedMessage("incorrect record data length");
      if (type === RECORD_TYPES.CNAME) record.target = new Reader(r.msg, start, start + length).name();
    }
    if (recordClass === CLASS_IN) into.push(record);
  }
}

/** Decodes a reply. Throws `MalformedMessage`. */
export function decodeReply(msg: Uint8Array): DnsReply {
  const r = new Reader(msg, 0, msg.length);
  const id = r.u16();
  const flags = r.u16();
  if ((flags & 0x8000) === 0) throw new MalformedMessage("not a reply");
  const questions = r.u16();
  const answerCount = r.u16();
  const authorityCount = r.u16();
  const additionalCount = r.u16();
  let question: DnsReply["question"];
  for (let i = 0; i < questions; i++) {
    question = { name: r.name(), type: r.u16() };
    r.u16();
  }
  const answers: DnsRecord[] = [];
  const authority: DnsRecord[] = [];
  const additional: DnsRecord[] = [];
  const truncated = (flags & 0x0200) !== 0;
  try {
    readRecords(r, answerCount, answers);
    readRecords(r, authorityCount, authority);
    readRecords(r, additionalCount, additional);
  } catch (err) {
    // A truncated reply may end within a record; those before it still count.
    if (!truncated) throw err;
  }
  const hasZone = authority.some((r) => r.data !== null && (r.type === RECORD_TYPES.SOA || r.type === RECORD_TYPES.NS));
  return { id, truncated, rcode: flags & 0xf, question, answers, others: [...additional, ...authority], hasZone };
}
