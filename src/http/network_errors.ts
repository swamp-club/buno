/**
 * Deno's errors for a failed `fetch()` or WebSocket connection, built from
 * Bun's. Loaded on the first failure (`globals/fetch.ts`,
 * `globals/websocket.ts`, `direct_tcp.ts`).
 *
 * Measured on Deno 2.9.9: a failed `fetch` rejects with `TypeError("fetch
 * failed")` without a `code`, whose `cause` is a plain `Error`: `error sending
 * request for url (<url>): client error (Connect): tcp connect error:
 * Connection refused (os error 111)`, the URL without its credentials and
 * fragment. A WebSocket that cannot connect gets an `error` event with the
 * message `NetworkError: failed to connect to WebSocket: tcp connect error`
 * and a `NetworkError` `DOMException` as `error`, then `close` with code 0;
 * one closed while connecting gets `Interrupted: operation canceled`.
 *
 * Known differences, where Bun's `fetch` does not report enough (`node:https`,
 * which `direct_tcp.ts` uses, does say why a handshake failed):
 * - After a redirect the URL is the first one, not the hop that failed, and a
 *   redirect to an invalid URL does not name it (Deno: `Invalid URL: '<url>'
 *   with base '<base>'`).
 * - `fetch` cannot tell a malformed status line or header from a reply that is
 *   not HTTP, so all read `invalid HTTP version parsed`.
 * - A connection closed before the response reads the same for `http:` and
 *   `https:` (Deno: `tls handshake eof` during the handshake) and for a reply
 *   that is not HTTP (Deno: `invalid HTTP version parsed`), and lacks Deno's
 *   `from <local address> for <url> (<remote address>)`.
 * - `fetch` reads the same for every failed TLS handshake that is not about the
 *   certificate, as if the server did not speak TLS (Deno names an alert:
 *   `received fatal alert: ProtocolVersion`).
 * - An expired certificate or one for another name lacks the dates and the
 *   list of valid names. A self-signed CA certificate reads `UnknownIssuer`
 *   (Deno: `Other(OtherError(CaUsedAsEndEntity))`).
 * - Errors while reading a response body, and those of a request body stream,
 *   keep Bun's text.
 */

import { abortReason, formatOsErrorMessage, Interrupted } from "../errors.ts";

/** Codes of a certificate whose issuer is not trusted. */
const UNKNOWN_ISSUER = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
]);

const TCP_CONNECT = new Set(["ECONNREFUSED", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN", "ETIMEDOUT", "EADDRNOTAVAIL", "EACCES", "EINVAL"]);

/**
 * Deno's text for a name that does not resolve (also for `Deno.connect` and
 * the listeners), or `undefined` for another code: Rust's `gai_strerror` text
 * on POSIX; on Windows the OS error alone (WSAHOST_NOT_FOUND).
 */
export function resolverText(code: string): string | undefined {
  if (code !== "ENOTFOUND" && code !== "EAI_NONAME" && code !== "EAI_AGAIN" && code !== "ENODATA") return undefined;
  if (process.platform === "win32") return "No such host is known. (os error 11001)";
  const text = code === "EAI_AGAIN"
    ? "Temporary failure in name resolution"
    : process.platform === "darwin"
    ? "nodename nor servname provided, or not known"
    : code === "ENODATA"
    ? "No address associated with hostname"
    : "Name or service not known";
  return `failed to lookup address information: ${text}`;
}

/** Alerts rustls (Deno) names differently from BoringSSL (Bun), other than in case. */
const ALERT_NAMES: Record<string, string> = {
  UNKNOWN_CA: "UnknownCA",
  UNKNOWN_PSK_IDENTITY: "UnknownPSKIdentity",
  UNRECOGNIZED_NAME: "UnrecognisedName",
  USER_CANCELLED: "UserCanceled",
};

/**
 * Deno's text for a failed TLS handshake from the BoringSSL error that a
 * WebSocket's `reason` (`EPROTO`) or an error of `node:https` ends with, or
 * `undefined` for one it has no text for.
 */
function handshakeText(reason: string): string | undefined {
  const alert = /:(?:SSLV3|TLSV1)_ALERT_([A-Z0-9_]+)$/.exec(reason)?.[1];
  if (alert !== undefined) {
    const name = ALERT_NAMES[alert] ?? alert.toLowerCase().replace(/(?:^|_)([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    return `received fatal alert: ${name}`;
  }
  return reason.endsWith(":WRONG_VERSION_NUMBER") ? NOT_TLS : undefined;
}

/** What failed, in the words Deno uses for both `fetch` and WebSocket, for a TLS or HTTP protocol error. */
function protocolText(code: string, url: URL): string | undefined {
  if (UNKNOWN_ISSUER.has(code)) return "invalid peer certificate: UnknownIssuer";
  if (code === "CERT_HAS_EXPIRED") return "invalid peer certificate: certificate expired";
  if (code === "CERT_NOT_YET_VALID") return "invalid peer certificate: certificate not valid yet";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    // A plaintext URL was redirected: the certificate is for a host not known here.
    if (url.protocol !== "https:" && url.protocol !== "wss:") return "invalid peer certificate: NotValidForName";
    return `invalid peer certificate: certificate not valid for name ${JSON.stringify(hostOf(url))}`;
  }
  return undefined;
}

const CLOSED = "connection closed before message completed";
const NOT_HTTP = "invalid HTTP version parsed";
const NOT_TLS = "received corrupt message of type InvalidContentType";

/**
 * Deno's text for a response the HTTP parser rejects, where it has one: that of
 * `node:http` (`HPE_…` codes) or of Bun's `fetch`.
 */
const PARSE_ERRORS: Record<string, string> = {
  HPE_INVALID_CONSTANT: NOT_HTTP,
  HPE_INVALID_VERSION: NOT_HTTP,
  HPE_INVALID_STATUS: "invalid HTTP status-code parsed",
  HPE_INVALID_HEADER_TOKEN: "invalid HTTP header parsed",
  HPE_INVALID_CONTENT_LENGTH: "invalid content-length parsed",
  HPE_UNEXPECTED_CONTENT_LENGTH: "invalid content-length parsed",
  HPE_HEADER_OVERFLOW: "message head is too large",
  Malformed_HTTP_Response: NOT_HTTP,
  InvalidContentLength: "invalid content-length parsed",
  ResponseHeadersTooLarge: "message head is too large",
  // Deno accepts these two responses.
  UnrequestedUpgrade: "unexpected 101 response",
  UnsupportedTransferEncoding: "unsupported transfer-encoding",
};

/** The hostname of `url`, without the brackets of an IPv6 address. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** The code of Bun's error (a plain `Error`) when an HTTP proxy refuses `CONNECT`. */
const PROXY_TUNNEL = "ERR_PROXY_TUNNEL";

function codeOf(err: unknown): string | undefined {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * Deno's `TypeError("fetch failed")` for a request that failed with `err`, an
 * error with a `code`. `unix`: the request went over a Unix socket.
 */
export function requestError(err: Error, url: URL, unix = false): TypeError {
  const code = codeOf(err) ?? "";
  const lookup = resolverText(code);
  let detail: string;
  if (TCP_CONNECT.has(code)) detail = `(Connect): ${unix ? "" : "tcp connect error: "}${formatOsErrorMessage(code)}`;
  else if (lookup !== undefined) detail = `(Connect): dns error: ${lookup}`;
  // A Unix proxy's socket path.
  else if (code === "ENAMETOOLONG") detail = "(Connect): path must be shorter than SUN_LEN";
  else if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") detail = `(Connect): ${formatOsErrorMessage(code)}`;
  else if (code === "ECONNRESET" || code === "EPIPE") detail = `(SendRequest): ${CLOSED}`;
  else if (code.startsWith("HPE_") || Object.hasOwn(PARSE_ERRORS, code)) detail = `(SendRequest): ${PARSE_ERRORS[code] ?? err.message}`;
  else if (code === PROXY_TUNNEL) detail = `(Connect): ${/: 407\b/.test(err.message) ? "proxy authentication required" : "unsuccessful tunnel"}`;
  else if (code === "EPROTO") detail = `(Connect): ${NOT_TLS}`;
  else if (code === "ERR_SOCKET_CLOSED") detail = "(Connect): tls handshake eof";
  else detail = `(Connect): ${protocolText(code, url) ?? handshakeText(err.message) ?? err.message}`;
  const shown = new URL(url);
  shown.username = "";
  shown.password = "";
  shown.hash = "";
  return new TypeError("fetch failed", {
    cause: new Error(`error sending request for url (${shown.href}): client error ${detail}`),
  });
}

/** Bun's error, which has no `code`, for a redirect after a streaming body. */
const BODY_NOT_REUSABLE = "Request body is a ReadableStream and cannot be replayed for this redirect";

/** Bun's error, which has no `code` either, for a `data:` URL without a comma or with bad base64. */
const BAD_DATA_URL = "failed to fetch the data URL";

/** Deno's redirect errors, which have no `cause` (an invalid URL's in our words; see above). */
export const REDIRECT_ERRORS = {
  TooManyRedirects: "Fetch failed: Maximum number of redirects (20) reached",
  UnexpectedRedirect: "Fetch failed: Encountered redirect while redirect mode is set to 'error'",
  UnsupportedRedirectProtocol: "Fetch failed: Can not redirect to a non HTTP(s) url",
  RequestBodyNotReusable: "Fetch failed: Can not redeliver a streaming request body after a redirect",
  RedirectURLInvalid: "Fetch failed: Redirect to an invalid URL",
  InvalidRedirectURL: "Fetch failed: Redirect to an invalid URL",
} as const;

/** Deno's error for `url`, whose scheme it does not fetch or which names no `Blob`. */
export function schemeError(url: URL): TypeError {
  return new TypeError(url.protocol === "blob:" ? "Blob for the given URL not found." : `Url scheme '${url.protocol.slice(0, -1)}' not supported`);
}

/**
 * `fetch` of a `file:` URL. Rejects with Deno's error for a method other than
 * `GET` and for a file that cannot be opened; Bun's own `fetch` does the rest.
 */
export async function fetchFile(
  native: (url: string) => Promise<Response>,
  { href }: URL,
  method: unknown,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  if (signal?.aborted) throw abortReason(signal);
  if (method !== "GET") throw new TypeError(`Fetching files only supports the GET method: received ${method}`);
  const { fileURLToPath } = require("node:url") as typeof import("node:url");
  const { constants, promises } = require("node:fs") as typeof import("node:fs");
  let path: string | undefined;
  try {
    path = fileURLToPath(href);
  } catch {
    // Bun's `fetch` refuses it too.
  }
  if (path !== undefined) {
    await promises.access(path, constants.R_OK).catch((err: NodeJS.ErrnoException) => {
      const nul = err.code === "ERR_INVALID_ARG_VALUE";
      throw new TypeError(`Error fetching file '${href}': ${nul ? "file name contained an unexpected NUL byte" : formatOsErrorMessage(err.code!)}`);
    });
  }
  return await native(href);
}

/**
 * The error Deno's `fetch(input, init)` would reject with where Bun's rejected
 * with `err`. The signal's reason and errors that are not Bun's network
 * errors (`TypeError`s with their own `code` and `errno`, or a refused proxy
 * tunnel) are returned unchanged, such as a file system error of a request
 * body stream.
 */
export function fetchError(err: unknown, input: string | URL | Request, init: RequestInit | undefined): unknown {
  const code = codeOf(err);
  if (!(err instanceof Error)) return err;
  if (code === undefined) {
    if (err.message === BODY_NOT_REUSABLE) return new TypeError(REDIRECT_ERRORS.RequestBodyNotReusable);
    // (Deno says what is wrong with the base64 too.)
    if (err.message === BAD_DATA_URL) return new TypeError(/^data:[^,]*$/i.test(input instanceof Request ? input.url : String(input)) ? "NoComma" : "InvalidBase64");
    return err;
  }
  if (!(err instanceof TypeError) && code !== PROXY_TUNNEL) return err;
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (signal?.aborted && err === signal.reason) return err;
  const url = new URL(
    input instanceof Request ? input.url : input,
    (globalThis as { location?: { href: string } }).location?.href,
  );
  // A scheme Bun does not fetch, or a `blob:` URL that was revoked.
  const unsupported = code === "ERR_INVALID_ARG_VALUE" && /^(?:protocol must be |Failed to resolve blob:)/.test(err.message);
  if (!unsupported && !Object.hasOwn(err, "errno") && code !== PROXY_TUNNEL) return err;
  if (unsupported || !["http:", "https:", "s3:"].includes(url.protocol)) return schemeError(url);
  if (Object.hasOwn(REDIRECT_ERRORS, code)) return new TypeError(REDIRECT_ERRORS[code as keyof typeof REDIRECT_ERRORS]);
  // Bun's own `unix` option, which `globals/fetch.ts` also sets for a client's Unix proxy.
  return requestError(err, url, typeof (init as { unix?: unknown } | undefined)?.unix === "string");
}

/**
 * The `message` and `error` of the `error` event Deno dispatches for a
 * WebSocket to `url` that failed to connect, from those of Bun's event.
 */
export function webSocketError(message: string, error: unknown, url: string): { message: string; error: Error } {
  // Bun: `WebSocket connection to '<url>' failed: <reason>`.
  const prefix = `WebSocket connection to '${url}' failed: `;
  const reason = message.startsWith(prefix) ? message.slice(prefix.length) : message.replace(/^WebSocket connection to '.*?' failed: /s, "");
  if (reason === "WebSocket is closed before the connection is established") {
    const canceled = Object.assign(new Interrupted("operation canceled"), { code: "EINTR" });
    return { message: "Interrupted: operation canceled", error: canceled };
  }
  const code = codeOf(error) ?? "";
  // The server's status, or that of a proxy that refused the tunnel.
  const status = /^(?:Expected 101 status code|Proxy authentication required|Proxy connection failed): (\d+)/.exec(reason);
  let detail: string;
  if (status) detail = `Invalid status code: ${status[1]}`;
  else if (TCP_CONNECT.has(code)) detail = "tcp connect error";
  else if (resolverText(code) !== undefined) detail = "dns error";
  else if (code === "ECONNRESET" || code === "EPIPE") detail = CLOSED;
  else if (code.startsWith("HPE_")) detail = PARSE_ERRORS[code] ?? reason;
  else if (code === "EPROTO") detail = handshakeText(reason) ?? reason;
  else detail = protocolText(code, new URL(url)) ?? reason;
  const text = `failed to connect to WebSocket: ${detail}`;
  return { message: `NetworkError: ${text}`, error: new DOMException(text, "NetworkError") };
}
