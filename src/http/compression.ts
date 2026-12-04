/**
 * `Deno.serve({ automaticCompression })` (item 46 §3.6).
 *
 * Measured on Deno 2.9.8 (and serve_test.ts): compression is off unless the
 * option is `true`, or the option is left out and
 * `DENO_SERVE_AUTOMATIC_COMPRESSION` is `1` or `true` (any case). A response
 * is compressed when the request accepts `br` or `gzip` (exact tokens; `q=0`
 * refuses; `br` wins over `gzip`), the response has a body, a compressible
 * `content-type`, and no `content-encoding`, `content-range` or
 * `cache-control: no-transform`. The compressed response drops
 * `content-length`, gets `content-encoding` and `vary: Accept-Encoding`, and a
 * strong `etag` becomes weak. Over HTTP/1.1 the body is streamed chunked, as in
 * Deno; over HTTP/2 Deno also sends the compressed `content-length` and buno
 * does not.
 */

const COMPRESSIBLE = new Set([
  "application/atom+xml",
  "application/dart",
  "application/ecmascript",
  "application/geo+json",
  "application/graphql",
  "application/javascript",
  "application/json",
  "application/ld+json",
  "application/manifest+json",
  "application/rss+xml",
  "application/rtf",
  "application/tar",
  "application/toml",
  "application/vnd.api+json",
  "application/wasm",
  "application/x-javascript",
  "application/x-ndjson",
  "application/x-tar",
  "application/x-www-form-urlencoded",
  "application/xhtml+xml",
  "application/xml",
  "application/yaml",
  "font/otf",
  "font/ttf",
  "image/bmp",
  "image/svg+xml",
  "image/vnd.microsoft.icon",
  "image/x-icon",
  "text/cache-manifest",
  "text/calendar",
  "text/css",
  "text/csv",
  "text/html",
  "text/javascript",
  "text/jsx",
  "text/markdown",
  "text/mdx",
  "text/plain",
  "text/richtext",
  "text/tab-separated-values",
  "text/tsx",
  "text/typescript",
  "text/vtt",
  "text/x-component",
  "text/x-markdown",
  "text/x-script",
  "text/xml",
  "text/yaml",
]);

function compressible(contentType: string | null): boolean {
  if (!contentType) return false;
  const essence = contentType.split(";")[0]!.trim().toLowerCase();
  return COMPRESSIBLE.has(essence) || /^application\/[^/]+\+(json|xml)$/.test(essence);
}

/** The server's setting: the option, else the environment variable. */
export function automaticCompression(option: unknown): boolean {
  if (option !== undefined) return option === true;
  const env = process.env.DENO_SERVE_AUTOMATIC_COMPRESSION?.toLowerCase();
  return env === "1" || env === "true";
}

function preferredEncoding(acceptEncoding: string | null): "br" | "gzip" | undefined {
  if (!acceptEncoding) return undefined;
  const accepted = new Set<string>();
  for (const part of acceptEncoding.split(",")) {
    const [token, ...params] = part.split(";").map((s) => s.trim());
    const q = params.find((p) => /^q=/i.test(p));
    if (q !== undefined && !(Number(q.slice(2)) > 0)) continue;
    accepted.add(token!.toLowerCase());
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return undefined;
}

/** The response to send: `response` itself, or a compressed copy. */
export function maybeCompress(request: Request, response: Response): Response {
  if (response.body === null || request.method === "HEAD") return response;
  const h = response.headers;
  if (h.has("content-encoding") || h.has("content-range")) return response;
  if (/(^|,)\s*no-transform\s*(,|$)/i.test(h.get("cache-control") ?? "")) return response;
  if (!compressible(h.get("content-type"))) return response;
  const encoding = preferredEncoding(request.headers.get("accept-encoding"));
  if (!encoding) return response;
  if (h.get("content-length") === "0") return response;

  const headers = new Headers(h);
  headers.delete("content-length");
  headers.set("content-encoding", encoding);
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (!/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(vary)) headers.set("vary", `${vary}, Accept-Encoding`);
  const etag = headers.get("etag");
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
  const format = (encoding === "br" ? "brotli" : "gzip") as ConstructorParameters<typeof CompressionStream>[0];
  return new Response(response.body.pipeThrough(new CompressionStream(format)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
