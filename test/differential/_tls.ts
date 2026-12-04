// Throwaway test PKI, generated in memory on import so no private key is ever
// committed: a CA, a server certificate for localhost / 127.0.0.1 / ::1, and a
// client certificate, all EC P-256 signed with ECDSA-SHA256.
//
// It uses only WebCrypto, so it runs the same under `deno test`, under
// `bun test` with the polyfill, and in Bun-only tests with no Deno global.
// The certificates are hand-encoded DER (just enough X.509 v3 for rustls and
// BoringSSL to accept them).

const enc = new TextEncoder();
const subtle = crypto.subtle;

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concat(parts);
  let len: number[];
  if (body.length < 0x80) len = [body.length];
  else {
    len = [];
    for (let n = body.length; n > 0; n >>= 8) len.unshift(n & 0xff);
    len.unshift(0x80 | len.length);
  }
  return concat([Uint8Array.of(tag, ...len), body]);
}

const seq = (...parts: Uint8Array[]) => tlv(0x30, ...parts);
const set = (...parts: Uint8Array[]) => tlv(0x31, ...parts);
const octets = (bytes: Uint8Array) => tlv(0x04, bytes);
const bits = (bytes: Uint8Array, unused = 0) => tlv(0x03, Uint8Array.of(unused), bytes);
const TRUE = tlv(0x01, Uint8Array.of(0xff));

/** A non-negative INTEGER from big-endian magnitude bytes. */
function int(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  const b = bytes.subarray(i);
  return tlv(0x02, b[0]! & 0x80 ? concat([Uint8Array.of(0), b]) : b);
}

function oid(dotted: string): Uint8Array {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [a! * 40 + b!];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >>> 7; v > 0; v >>>= 7) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(out));
}

function time(d: Date): Uint8Array {
  const iso = d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"; // YYYYMMDDHHMMSSZ
  // RFC 5280: UTCTime through 2049, GeneralizedTime from 2050.
  return d.getUTCFullYear() < 2050 ? tlv(0x17, enc.encode(iso.slice(2))) : tlv(0x18, enc.encode(iso));
}

const name = (cn: string) => seq(set(seq(oid("2.5.4.3"), tlv(0x0c, enc.encode(cn)))));

function extension(id: string, critical: boolean, value: Uint8Array): Uint8Array {
  return critical ? seq(oid(id), TRUE, octets(value)) : seq(oid(id), octets(value));
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const SERVER_AUTH = oid("1.3.6.1.5.5.7.3.1");
const CLIENT_AUTH = oid("1.3.6.1.5.5.7.3.2");

function pem(label: string, der: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

interface Party {
  name: Uint8Array;
  keys: CryptoKeyPair;
  keyId: Uint8Array;
}

async function party(cn: string): Promise<Party> {
  const keys = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const point = new Uint8Array(await subtle.exportKey("raw", keys.publicKey));
  const keyId = new Uint8Array(await subtle.digest("SHA-1", point));
  return { name: name(cn), keys, keyId };
}

async function certificate(subject: Party, issuer: Party, extensions: Uint8Array[]): Promise<string> {
  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, int(Uint8Array.of(2))), // v3
    int(serial),
    ECDSA_SHA256,
    issuer.name,
    seq(time(new Date(now - 86_400_000)), time(new Date(now + 10 * 365 * 86_400_000))),
    subject.name,
    new Uint8Array(await subtle.exportKey("spki", subject.keys.publicKey)),
    tlv(0xa3, seq(
      extension("2.5.29.14", false, octets(subject.keyId)), // subjectKeyIdentifier
      extension("2.5.29.35", false, seq(tlv(0x80, issuer.keyId))), // authorityKeyIdentifier
      ...extensions,
    )),
  );
  // WebCrypto signs as r || s; X.509 wants SEQUENCE { r INTEGER, s INTEGER }.
  const rs = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, issuer.keys.privateKey, tbs));
  const sig = seq(int(rs.subarray(0, 32)), int(rs.subarray(32)));
  return pem("CERTIFICATE", seq(tbs, ECDSA_SHA256, bits(sig)));
}

async function privateKey(p: Party): Promise<string> {
  return pem("PRIVATE KEY", new Uint8Array(await subtle.exportKey("pkcs8", p.keys.privateKey)));
}

const leaf = (eku: Uint8Array[]) => [
  extension("2.5.29.19", true, seq()), // basicConstraints CA:FALSE
  extension("2.5.29.15", true, bits(Uint8Array.of(0x80), 7)), // keyUsage digitalSignature
  extension("2.5.29.37", false, seq(...eku)), // extKeyUsage
];

const ca = await party("buno test CA");
const server = await party("localhost");
const client = await party("buno test client");

export const caCert = await certificate(ca, ca, [
  extension("2.5.29.19", true, seq(TRUE)), // basicConstraints CA:TRUE
  extension("2.5.29.15", true, bits(Uint8Array.of(0x06), 1)), // keyUsage keyCertSign, cRLSign
]);

export const serverCert = await certificate(server, ca, [
  ...leaf([SERVER_AUTH, CLIENT_AUTH]),
  extension("2.5.29.17", false, seq( // subjectAltName
    tlv(0x82, enc.encode("localhost")),
    tlv(0x87, Uint8Array.of(127, 0, 0, 1)),
    tlv(0x87, Uint8Array.of(...new Array(15).fill(0), 1)),
  )),
]);
export const serverKey = await privateKey(server);

export const clientCert = await certificate(client, ca, leaf([CLIENT_AUTH]));
export const clientKey = await privateKey(client);
