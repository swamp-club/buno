// A local HTTP server of remote Deno-style modules, shared by the remote
// module tests, plus a temporary project that imports them.

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TS = "application/typescript; charset=utf-8";
const JS = "text/javascript; charset=utf-8";

type Route = { type?: string; body: string } | { redirect: string } | { status: number } | { delayMs: number };

const routes: Record<string, Route> = {
  "/mod.ts": {
    type: TS,
    body: [
      `import { dep } from "./dep.ts";`,
      `import { js } from "./lib.js";`,
      `import data from "./data.json" with { type: "json" };`,
      `import { moved } from "./old/entry.ts";`,
      `import { version } from "npm:isodep@1";`,
      `import { mapped } from "mapped";`,
      `import type { Nothing } from "./types.ts";`,
      `const typed: string = "ts";`,
      `export const remote: Record<string, unknown> & { nothing?: Nothing } = { typed, dep, js, data, moved, version, mapped };`,
    ].join("\n"),
  },
  "/dep.ts": { type: "text/typescript", body: `export const dep: string = "dep";` },
  "/lib.js": { type: JS, body: `export const js = "js";` },
  "/requires.js": { type: JS, body: `const lib = require("./lib.js");\nexport const js = lib.js;` },
  "/data.json": { type: "application/json", body: `{ "json": true }` },
  "/old/entry.ts": { redirect: "/v2/entry.ts" },
  "/old/rel.ts": { type: TS, body: `export const rel = "WRONG: resolved against the requested URL";` },
  "/v2/entry.ts": {
    type: TS,
    // (Minifiers write escapes in specifiers.)
    body:
      `import { rel } from "./r\\x65l.ts";\nimport { abs } from "/abs/root.ts";\nexport const moved: string = rel + "+" + abs;`,
  },
  "/v2/rel.ts": { type: TS, body: `export const rel: string = "v2/rel";` },
  "/abs/root.ts": { type: TS, body: `export const abs: string = "abs";` },
  // No extension: the Content-Type decides.
  "/esm": { type: JS, body: `export default "esm";` },
  "/plain.ts": { type: "text/plain", body: `export const plain: number = 1;` },
  "/page.html": { type: "text/html", body: "<!doctype html>" },
  "/gone.ts": { status: 404 },
  "/slow.ts": { delayMs: 2_000 },
};

/** What the project's main.ts prints. */
export const remoteOutput = {
  typed: "ts",
  dep: "dep",
  js: "js",
  data: { json: true },
  moved: "v2/rel+abs",
  version: "isodep@1",
  mapped: "mapped",
  esm: "esm",
};

export interface RemoteServer {
  base: string;
  /** Requests per path. */
  hits: Map<string, number>;
  total(): number;
  stop(): Promise<void>;
}

export function startRemoteServer(): RemoteServer {
  const hits = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const route = routes[path];
      if (!route) return new Response("not found", { status: 404 });
      if ("redirect" in route) return Response.redirect(new URL(route.redirect, req.url).href, 302);
      if ("status" in route) return new Response("nope", { status: route.status });
      if ("delayMs" in route) {
        await Bun.sleep(route.delayMs);
        return new Response("export {};", { headers: { "content-type": TS } });
      }
      return new Response(route.body, { headers: route.type ? { "content-type": route.type } : {} });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    hits,
    total: () => [...hits.values()].reduce((a, b) => a + b, 0),
    stop: () => server.stop(true),
  };
}

export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * A project directory with a deno.json mapping `mapped`, and entry files:
 * `main.ts` (the full remote graph) and `uncached.ts` (a URL main.ts does
 * not reach).
 */
export function writeRemoteProject(base: string): string {
  const dir = tempDir("buno-remote-project-");
  writeFileSync(join(dir, "deno.json"), JSON.stringify({ imports: { mapped: "./mapped.ts" } }));
  writeFileSync(join(dir, "mapped.ts"), `export const mapped: string = "mapped";\n`);
  writeFileSync(
    join(dir, "main.ts"),
    `import { remote } from "${base}/mod.ts";\nimport esm from "${base}/esm";\n` +
      `console.log(JSON.stringify({ ...remote, esm }));\n`,
  );
  writeFileSync(join(dir, "uncached.ts"), `import { plain } from "${base}/plain.ts";\nconsole.log(plain);\n`);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  return dir;
}
