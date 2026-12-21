/**
 * `Deno.resolveDns`: a stub resolver over `node:dgram` and `node:net`.
 *
 * Not `node:dns`: Bun's `Resolver` splits a TXT record's strings into
 * separate records, decodes them as UTF-8, rejects `ANAME`, and did not
 * settle within 20 s for a server that does not answer.
 *
 * Measured on Deno 2.9.9 (hickory):
 * - The hosts file, and then `localhost`, answer A, AAAA and PTR queries
 *   without a server, also when `nameServer` is given (but not when the system
 *   has no server at all). `localhost`, `*.invalid` and `*.onion` never reach a
 *   server, also as the target of a CNAME; the hosts file has no say there.
 * - A query is tried `attempts + 1` times (default 3) of `timeout` seconds
 *   (default 5) before `TimedOut`. A refused UDP port counts as silence.
 *   A truncated reply is fetched again over TCP. Replies that are malformed
 *   or do not match the query are ignored.
 * - Two servers are asked at a time. The first with records wins; a server
 *   without them only decides once the others have answered or timed out,
 *   unless its authority section has an SOA or NS record: then it decides at
 *   once, whatever its code.
 * - Any reply without records (NXDOMAIN, SERVFAIL, REFUSED, empty) is
 *   `NotFound`, naming the last name asked for, which may be a CNAME's target.
 *   Records of an NXDOMAIN reply count; those of other errors do not.
 * - Records of the authority and additional sections count too: a server that
 *   refers to a zone's own servers answers an NS query that way.
 * - A CNAME whose target the reply leaves out is followed, for at most 8
 *   queries in all, except for CNAME and ANY queries. ANY skips the records
 *   Deno has no value for; asking for such a type itself is `NotSupported`.
 * - System lookups use resolv.conf's `search`, `domain`, `ndots`, `timeout`
 *   and `attempts`; a `nameServer` lookup uses none of them. Without a
 *   `domain`, the hostname's own domain is searched.
 *
 * Differs from Deno: Deno fails every lookup when resolv.conf has a line or
 * option it does not know; those are skipped here.
 */

import type * as dgram from "node:dgram";
import type * as dns from "node:dns";
import type * as net from "node:net";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { abortReason, formatOsErrorMessage, NotFound, NotSupported, TimedOut } from "../errors.ts";
import {
  decodeReply,
  type DnsRecord,
  type DnsReply,
  encodeQuery,
  formatIPv6,
  formatName,
  MAX_NAME,
  type Name,
  parseConfigName,
  parseName,
  RECORD_TYPES,
  sameName,
  wireLength,
} from "./dns_wire.ts";

// Required, not imported, for the same reason as in ./tcp.ts.
const nodeDgram = require("node:dgram") as typeof dgram;
const nodeNet = require("node:net") as typeof net;
// Not the global timers, which tests replace with fakes.
const timers = require("node:timers") as typeof import("node:timers");

const DEFAULT_PORT = 53;
const MAX_CHAIN = 8;
const CONCURRENT_SERVERS = 2;
const NXDOMAIN = 3;
/** The longest delay a timer takes; a longer one would fire at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface CaaRecord {
  critical: boolean;
  tag: string;
  value: string;
}
export interface MxRecord {
  preference: number;
  exchange: string;
}
export interface NaptrRecord {
  order: number;
  preference: number;
  flags: string;
  services: string;
  regexp: string;
  replacement: string;
}
export interface SoaRecord {
  mname: string;
  rname: string;
  serial: number;
  refresh: number;
  retry: number;
  expire: number;
  minimum: number;
}
export interface SrvRecord {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

/** What each record type resolves to an array of. */
export interface DnsRecordTypes {
  A: string;
  AAAA: string;
  ANAME: string;
  CAA: CaaRecord;
  CNAME: string;
  MX: MxRecord;
  NAPTR: NaptrRecord;
  NS: string;
  PTR: string;
  SOA: SoaRecord;
  SRV: SrvRecord;
  TXT: string[];
}

export interface ResolveDnsOptions {
  nameServer?: { ipAddr: string; port?: number };
  signal?: AbortSignal;
}

interface Server {
  address: string;
  port: number;
}

export interface ResolverConfig {
  servers: Server[];
  /** Suffixes for names without a trailing dot, in order. */
  search: Name[];
  ndots: number;
  timeoutMs: number;
  /** Retries after the first try. */
  attempts: number;
}

/** Deno's text for a failure to send or receive. */
function ioError(message: string): Error {
  return new Error(`proto error: io error: ${message}`);
}

/** The error of a lookup that was answered without records. */
function noRecords(name: Name, typeName: string): NotFound {
  return new NotFound(
    `proto error: no records found for Query { name: Name("${formatName(name)}"), query_type: ${typeName}, query_class: IN }`,
  );
}

// ---------------------------------------------------------------------------
// Configuration.

const isWindows = process.platform === "win32";

/**
 * Parses resolv.conf. Lines and options it does not know are skipped.
 * `host` is the machine's name, whose domain is the default `domain`.
 */
export function parseResolvConf(text: string, host = ""): ResolverConfig {
  const config: ResolverConfig = { servers: [], search: [], ndots: 1, timeoutMs: 5000, attempts: 2 };
  const dot = host.indexOf(".");
  let domain = dot > 0 ? suffix(host.slice(dot + 1)) : undefined;
  for (const line of text.split(/\r?\n/)) {
    const [keyword, ...values] = line.replace(/[#;].*$/, "").trim().split(/\s+/);
    if (keyword === "nameserver" && values[0] && nodeNet.isIP(values[0])) {
      config.servers.push({ address: values[0], port: DEFAULT_PORT });
    } else if (keyword === "search") {
      config.search = values.map(suffix).filter((n) => n !== undefined);
    } else if (keyword === "domain" && values[0]) {
      domain = suffix(values[0]);
      config.search = []; // the later of `search` and `domain` decides
    } else if (keyword === "options") {
      for (const option of values) {
        const [, name, value] = /^(ndots|timeout|attempts):(\d+)$/.exec(option) ?? [];
        if (name === "ndots") config.ndots = Number(value);
        else if (name === "timeout") config.timeoutMs = Math.min((Number(value) || 5) * 1000, MAX_TIMEOUT_MS);
        else if (name === "attempts") config.attempts = Number(value);
      }
    }
  }
  if (domain && !config.search.some((s) => sameName(s, domain!))) config.search.unshift(domain);
  return config;
}

function suffix(text: string): Name | undefined {
  const name = parseConfigName(text);
  return name?.length ? name : undefined;
}

function systemConfig(): ResolverConfig {
  if (!isWindows) {
    let text: string;
    try {
      text = readFileSync("/etc/resolv.conf", "utf8");
    } catch (err) {
      throw ioError(formatOsErrorMessage((err as { code: string }).code));
    }
    return parseResolvConf(text, hostname());
  }
  const config = parseResolvConf("");
  for (const server of (require("node:dns") as typeof dns).getServers()) {
    // `1.2.3.4`, `1.2.3.4:53`, `::1` or `[::1]:53`.
    const [, address, port] = /^\[?(.*?)\]?(?:(?<=\]|^[^:]*):(\d+))?$/.exec(server) ?? [];
    if (address && nodeNet.isIP(address)) config.servers.push({ address, port: Number(port ?? DEFAULT_PORT) });
  }
  return config;
}

/** The port as Deno's op casts it to a u16: truncated, and clamped to the range. */
function castPort(port: unknown): number {
  if (port === undefined) return DEFAULT_PORT;
  if (typeof port !== "number") throw new TypeError("expected type `v8::data::Number`, got `v8::data::Value`");
  return Math.min(Math.max(Math.trunc(port) || 0, 0), 65535);
}

function customConfig(nameServer: { ipAddr: string; port?: number }): ResolverConfig {
  const address = String(nameServer.ipAddr);
  const port = castPort(nameServer.port);
  if (!nodeNet.isIP(address) || address.includes("%")) throw new Error("invalid IP address syntax");
  return { ...parseResolvConf(""), servers: [{ address, port }] };
}

/** The names to try for a query, in order. */
export function candidateNames(name: Name, absolute: boolean, config: ResolverConfig): Name[] {
  if (absolute || name.length === 0) return [name];
  // A suffix that makes the name too long for a message is not tried.
  const searched = config.search.map((s) => [...name, ...s]).filter((n) => wireLength(n) <= MAX_NAME);
  const asIsFirst = name.length > config.ndots || sameName(name, ["localhost"]);
  return asIsFirst ? [name, ...searched] : [...searched, name];
}

// ---------------------------------------------------------------------------
// Answers that need no server.

const HOSTS_FILE = isWindows ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\drivers\\etc\\hosts` : "/etc/hosts";

/** The 32 hexadecimal digits of an IPv6 address. */
function hexDigits(address: string): string {
  const [head = "", tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const groups = (s: string) => s === "" ? [] : s.split(":").map((g) => g.padStart(4, "0"));
  const left = groups(head);
  const right = groups(tail ?? "");
  return [...left, ...Array<string>(8 - left.length - right.length).fill("0000"), ...right].join("");
}

/** `in-addr.arpa` / `ip6.arpa` name of an address. */
function reverseName(address: string): Name {
  if (nodeNet.isIPv4(address)) return [...address.split(".").reverse(), "in-addr", "arpa"];
  return [...hexDigits(address)].reverse().concat("ip6", "arpa");
}

/** Records of the hosts file for a name. */
export function hostsRecords(text: string, name: Name, type: number): string[] {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [address, ...hosts] = line.replace(/#.*$/, "").trim().split(/\s+/);
    const family = nodeNet.isIP(address ?? "");
    if (!address || family === 0 || address.includes("%")) continue;
    const names = hosts.map((h) => parseConfigName(h.toLowerCase())).filter((n) => n !== undefined);
    if (type === RECORD_TYPES.PTR) {
      if (sameName(reverseName(address), name)) found.push(...names.map(formatName));
    } else if (type === (family === 4 ? RECORD_TYPES.A : RECORD_TYPES.AAAA) && names.some((n) => sameName(n, name))) {
      found.push(family === 4 ? address : formatIPv6(Buffer.from(hexDigits(address), "hex")));
    }
  }
  return [...new Set(found)];
}

const LOOPBACK_V6 = reverseName("::1");

/** `localhost`, a name under it, or the reverse name of a loopback address. */
function isLoopback(name: Name): boolean {
  return sameName(name.slice(-1), ["localhost"]) || sameName(name.slice(-3), ["127", "in-addr", "arpa"]) || sameName(name, LOOPBACK_V6);
}

/** Records of names no server is asked for, or `[]` when the answer is that there are none. */
function specialRecords(name: Name, type: number): string[] | undefined {
  if (isLoopback(name)) {
    if (type === RECORD_TYPES.A) return ["127.0.0.1"];
    if (type === RECORD_TYPES.AAAA) return ["::1"];
    return type === RECORD_TYPES.PTR ? ["localhost."] : [];
  }
  const top = name.at(-1)?.toLowerCase(); // a CNAME's target keeps its case
  return top === "invalid" || top === "onion" ? [] : undefined;
}

function readHosts(): string {
  try {
    return readFileSync(HOSTS_FILE, "utf8");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Transport.

interface Query {
  name: Name;
  type: number;
  timeoutMs: number;
  /** Aborted when the lookup settles; ends every exchange still open. */
  done: AbortSignal;
}

/** The reply in `msg` if it answers the query. */
function matchReply(msg: Uint8Array, id: number, query: Query): DnsReply | undefined {
  let reply: DnsReply;
  try {
    reply = decodeReply(msg);
  } catch {
    return undefined;
  }
  const q = reply.question;
  return reply.id === id && (!q || (q.type === query.type && sameName(q.name, query.name))) ? reply : undefined;
}

function randomId(): number {
  return crypto.getRandomValues(new Uint16Array(1))[0]!;
}

/** Runs one exchange: `start` gets callbacks, and returns how to close its socket. */
function exchange(
  query: Query,
  start: (resolve: (reply: DnsReply) => void, reject: (err: Error) => void) => () => void,
): Promise<DnsReply> {
  return new Promise((resolve, reject) => {
    let close: (() => void) | undefined;
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      query.done.removeEventListener("abort", onDone);
      close?.();
      action();
    };
    const onDone = () => settle(() => reject(abortReason(query.done)));
    const timer = timers.setTimeout(
      () => settle(() => reject(new TimedOut("proto error: request timed out"))),
      query.timeoutMs,
    );
    query.done.addEventListener("abort", onDone, { once: true });
    if (query.done.aborted) return onDone();
    close = start((reply) => settle(() => resolve(reply)), (err) => settle(() => reject(err)));
    if (settled) close();
  });
}

function socketError(err: unknown): Error {
  const { code, message } = err as { code?: string; message: string };
  return ioError(code ? formatOsErrorMessage(code) : message);
}

function askUdp(server: Server, query: Query): Promise<DnsReply> {
  const id = randomId();
  return exchange(query, (resolve, reject) => {
    const socket = nodeDgram.createSocket(nodeNet.isIPv6(server.address) ? "udp6" : "udp4");
    let open = true;
    const fail = (err: unknown) => {
      // Deno does not see ICMP errors: a closed port is a server that is silent.
      // Windows reports them as ECONNRESET, which UDP has no other use for.
      const code = (err as { code?: string } | null | undefined)?.code;
      if (err && code !== "ECONNREFUSED" && code !== "ECONNRESET") reject(socketError(err));
    };
    socket.on("error", fail);
    socket.on("message", (msg) => {
      const reply = matchReply(msg, id, query);
      if (reply) resolve(reply);
    });
    try {
      // Connected, so the system only delivers datagrams from this server.
      const onConnect = (err?: unknown) => {
        if (!open) return;
        const packet = encodeQuery(id, query.name, query.type);
        // Without a route to the server Bun fails to connect, with an error
        // that does not say why; sending unconnected gives the system's code.
        if (err) socket.send(packet, server.port, server.address, fail);
        else socket.send(packet, fail);
      };
      socket.connect(server.port, server.address, onConnect);
    } catch (err) {
      fail(err);
    }
    return () => {
      if (!open) return;
      open = false;
      try {
        socket.close();
      } catch {
        // Not bound yet: nothing to close.
      }
    };
  });
}

function askTcp(server: Server, query: Query): Promise<DnsReply> {
  const id = randomId();
  return exchange(query, (resolve, reject) => {
    const socket = nodeNet.connect({ host: server.address, port: server.port });
    let received: Buffer = Buffer.alloc(0);
    socket.on("connect", () => {
      const packet = encodeQuery(id, query.name, query.type);
      const length = Buffer.alloc(2);
      length.writeUInt16BE(packet.length);
      socket.write(Buffer.concat([length, packet]));
    });
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 2) {
        const end = 2 + received.readUInt16BE(0);
        if (received.length < end) return;
        const reply = matchReply(received.subarray(2, end), id, query);
        if (reply) return resolve(reply);
        received = received.subarray(end);
      }
    });
    socket.on("error", (err) => reject(socketError(err)));
    socket.on("close", () => reject(ioError("unexpected end of file")));
    return () => socket.destroy();
  });
}

async function ask(server: Server, query: Query): Promise<DnsReply> {
  // Nothing can be sent to port 0 (EINVAL); Bun would refuse it differently.
  if (server.port === 0) throw ioError(formatOsErrorMessage("EINVAL"));
  const reply = await askUdp(server, query);
  return reply.truncated ? askTcp(server, query) : reply;
}

function isOfType(record: DnsRecord, type: number): boolean {
  return record.type === type || type === RECORD_TYPES.ANY;
}

/** Whether a reply has records to look at. */
function hasRecords(reply: DnsReply, name: Name, type: number): boolean {
  if (reply.rcode !== 0 && reply.rcode !== NXDOMAIN) return false;
  return reply.answers.length > 0 || reply.others.some((r) => isOfType(r, type) && sameName(r.name, name));
}

/** One try: asks the servers, two at a time, for a reply that decides. */
export function askServers(servers: Server[], query: Query): Promise<DnsReply> {
  return new Promise((resolve, reject) => {
    let next = 0;
    let running = 0;
    let won = false;
    let negative: DnsReply | undefined;
    let error: unknown;
    const step = () => {
      if (won) return;
      while (running < CONCURRENT_SERVERS && next < servers.length) {
        running++;
        ask(servers[next++]!, query).then((reply) => {
          // As in Deno, a negative reply that names its zone is final.
          const final = reply.hasZone && !reply.truncated;
          if (!final && !hasRecords(reply, query.name, query.type)) {
            negative ??= reply;
            return;
          }
          won = true;
          resolve(reply);
        }, (err) => {
          error = err;
        }).finally(() => {
          running--;
          step();
        });
      }
      if (running > 0) return;
      if (negative) resolve(negative);
      else reject(error);
    };
    step();
  });
}

// ---------------------------------------------------------------------------
// Lookups.

/** The values of `type` for `name` in a reply, or the name to ask for `next` when its CNAMEs lead out of it. */
function readAnswers(reply: DnsReply, name: Name, type: number): { values?: unknown[]; next?: Name } {
  if (!hasRecords(reply, name, type)) return {};
  const chain = [name];
  // At most one step per answer, so a loop of CNAMEs ends.
  for (let i = 0; i < reply.answers.length && type !== RECORD_TYPES.ANY; i++) {
    const alias = reply.answers.find((a) => a.target && sameName(a.name, chain.at(-1)!));
    if (!alias) break;
    chain.push(alias.target!);
  }
  const matching = [...reply.answers, ...reply.others].filter((r) =>
    isOfType(r, type) && chain.some((n) => sameName(n, r.name))
  );
  if (matching.length === 0) return chain.length > 1 ? { next: chain.at(-1)! } : {};
  if (type !== RECORD_TYPES.ANY && matching.some((r) => r.data === undefined)) {
    throw new NotSupported("Provided record type is not supported");
  }
  return { values: matching.map((r) => r.data).filter((data) => data !== undefined && data !== null) };
}

async function lookup(start: Name, type: number, typeName: string, config: ResolverConfig, done: AbortSignal): Promise<unknown[]> {
  let name = start;
  for (let queries = 1;; queries++) {
    const special = specialRecords(name, type);
    if (special?.length) return special;
    if (special) throw noRecords(name, typeName);
    let reply: DnsReply | undefined;
    for (let attempt = 0; !reply; attempt++) {
      try {
        reply = await askServers(config.servers, { name, type, timeoutMs: config.timeoutMs, done });
      } catch (err) {
        if (attempt >= config.attempts || done.aborted) throw err;
      }
    }
    const { values, next } = readAnswers(reply, name, type);
    if (values) return values;
    if (!next || queries === MAX_CHAIN) throw noRecords(name, typeName);
    name = next;
  }
}

function recordType(value: unknown): number {
  if (typeof value !== "string") {
    const got = value === null || value === undefined ? String(value) : typeof value === "number" ? "Number" : "Object";
    throw new TypeError(`serde_v8 error: invalid type; expected: enum, got: ${got}`);
  }
  if (!Object.hasOwn(RECORD_TYPES, value)) {
    const names = Object.keys(RECORD_TYPES).map((n) => `\`${n}\``).join(", ");
    throw new TypeError(`unknown variant \`${value}\`, expected one of ${names}`);
  }
  if (value === "Unknown") throw new TypeError("serde_v8 error: invalid type; expected: integer, got: undefined");
  return RECORD_TYPES[value as keyof typeof RECORD_TYPES];
}

function checkObject(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== "object") {
    throw new TypeError("expected type `v8::data::Object`, got `v8::data::Value`");
  }
}

export async function resolveDns<T extends keyof DnsRecordTypes>(
  query: string,
  type: T,
  options?: ResolveDnsOptions | null,
): Promise<DnsRecordTypes[T][]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  try {
    return await resolveQuery(query, type, options);
  } finally {
    // As in Deno, an abort wins over any other outcome, also when no server was asked.
    signal?.throwIfAborted();
  }
}

async function resolveQuery<T extends keyof DnsRecordTypes>(
  query: string,
  type: T,
  options: ResolveDnsOptions | null | undefined,
): Promise<DnsRecordTypes[T][]> {
  const signal = options?.signal;
  checkObject(options);
  checkObject(options?.nameServer);
  const code = recordType(type);
  const config = options?.nameServer ? customConfig(options.nameServer) : systemConfig();
  const parsed = parseName(String(query));
  if (!parsed) throw new TypeError(`Invalid DNS query name: '${query}'`);
  const names = candidateNames(parsed.name, parsed.absolute, config);

  if (config.servers.length === 0) throw ioError("no nameservers found in config");
  const hosts = readHosts();

  const done = new AbortController();
  const onAbort = () => done.abort(abortReason(signal!));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let error: unknown;
    for (const name of names) {
      try {
        const known = hostsRecords(hosts, name, code);
        return (known.length > 0 ? known : await lookup(name, code, type, config, done.signal)) as DnsRecordTypes[T][];
      } catch (err) {
        if (signal?.aborted || err instanceof NotSupported) throw err;
        error = err;
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    done.abort(); // closes the sockets of servers that lost the race
  }
}
