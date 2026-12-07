// A tiny npm registry served by Bun.serve, so installer tests run without
// the network. Tarballs are generated here (ustar + gzip).

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export interface FakePackage {
  name: string;
  version: string;
  /** Files under the package root (package.json is generated unless given). */
  files: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  exports?: Record<string, string>;
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

/** A gzipped ustar archive with every file under `package/`. */
export function tarball(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const [path, text] of Object.entries(files)) {
    const body = enc.encode(text);
    const header = new Uint8Array(512);
    const put = (s: string, at: number) => header.set(enc.encode(s), at);
    put(`package/${path}`, 0);
    put(octal(0o644, 8), 100);
    put(octal(0, 8), 108);
    put(octal(0, 8), 116);
    put(octal(body.length, 12), 124);
    put(octal(0, 12), 136);
    put("        ", 148);
    put("0", 156);
    put("ustar\0", 257);
    put("00", 263);
    let sum = 0;
    for (const b of header) sum += b;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, new Uint8Array((512 - (body.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(blocks));
}

export interface FakeRegistry {
  url: string;
  /** Request paths seen so far. */
  requests: string[];
  stop(): void;
}

export function startRegistry(packages: FakePackage[]): FakeRegistry {
  const tarballs = new Map<string, Uint8Array>();
  const byName = new Map<string, FakePackage[]>();
  for (const p of packages) {
    const files = {
      "package.json": JSON.stringify({
        name: p.name,
        version: p.version,
        type: "module",
        ...(p.exports ? { exports: p.exports } : { main: "./index.js" }),
        ...(p.dependencies ? { dependencies: p.dependencies } : {}),
        ...(p.peerDependencies ? { peerDependencies: p.peerDependencies } : {}),
      }),
      ...p.files,
    };
    tarballs.set(`${p.name}@${p.version}`, tarball(files));
    byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  }
  const requests: string[] = [];
  let origin = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req): Response {
      const { pathname } = new URL(req.url);
      requests.push(pathname);
      const tgz = /^\/-\/tarball\/(.+)\/([^/]+)\.tgz$/.exec(pathname);
      if (tgz) {
        const body = tarballs.get(`${decodeURIComponent(tgz[1]!)}@${tgz[2]}`);
        return body ? new Response(body) : new Response("not found", { status: 404 });
      }
      const name = decodeURIComponent(pathname.slice(1));
      const versions = byName.get(name);
      if (!versions) return Response.json({ error: "not found" }, { status: 404 });
      const doc = {
        name,
        "dist-tags": { latest: versions.at(-1)!.version },
        versions: Object.fromEntries(versions.map((p) => {
          const body = tarballs.get(`${p.name}@${p.version}`)!;
          return [p.version, {
            name: p.name,
            version: p.version,
            ...(p.dependencies ? { dependencies: p.dependencies } : {}),
            ...(p.peerDependencies ? { peerDependencies: p.peerDependencies } : {}),
            dist: {
              tarball: `${origin}/-/tarball/${encodeURIComponent(p.name)}/${p.version}.tgz`,
              shasum: createHash("sha1").update(body).digest("hex"),
              integrity: `sha512-${createHash("sha512").update(body).digest("base64")}`,
            },
          }];
        })),
      };
      return Response.json(doc);
    },
  });
  origin = server.url.origin;
  return { url: `${origin}/`, requests, stop: () => server.stop(true) };
}

/** isodep@1/@2 (npm) and @jsr/fix__dual@1/@2 (jsr) with marker exports, plus a transitive jsr dependency. */
export function fixturePackages(): FakePackage[] {
  const isodep = (major: number): FakePackage => ({
    name: "buno-test-isodep",
    version: `${major}.0.0`,
    exports: { ".": "./index.js", "./extra": "./extra.js" },
    files: {
      "index.js": `export const version = "isodep@${major}";\n`,
      "extra.js": `export const extra = "isodep@${major}/extra";\n`,
    },
  });
  const dual = (major: number): FakePackage => ({
    name: "@jsr/fix__dual",
    version: `${major}.0.0`,
    exports: { ".": "./mod.js", "./sub": "./sub.js" },
    ...(major === 2 ? { dependencies: { "@jsr/fix__base": "^1.0.0" } } : {}),
    files: {
      "mod.js": major === 2
        ? `import { base } from "@jsr/fix__base";\nexport const dual = "@fix/dual@2+" + base;\n`
        : `export const dual = "@fix/dual@1";\n`,
      "sub.js": `export const sub = "@fix/dual@${major}/sub";\n`,
    },
  });
  return [
    isodep(1),
    isodep(2),
    dual(1),
    dual(2),
    { name: "@jsr/fix__base", version: "1.2.0", files: { "index.js": `export const base = "base@1.2.0";\n` } },
  ];
}
