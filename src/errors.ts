/**
 * `Deno.errors.*` and the central OS-error translation used by every
 * filesystem, process, and network adapter.
 *
 * Shapes measured on Deno 2.9.8:
 * - Each class directly extends `Error` and is written exactly like Deno's
 *   (`constructor(msg, opts) { super(msg, opts); this.name = "<Class>"; }`),
 *   so `name` is an own, writable, enumerable property set after `message`
 *   and `cause`, and subclasses keep the base class name.
 * - `Deno.errors` is an ordinary extensible object whose members are plain
 *   writable/enumerable/configurable data properties.
 * - OS-originated errors carry an own enumerable `code` (for example
 *   `"ENOENT"`), assigned after `name`.
 * - Messages read `<description> (os error <errno>)`, followed by
 *   `: <op> '<path>'` or `: <op> '<from>' -> '<to>'` when the operation has
 *   paths. Network errors carry no op suffix.
 * - `EINVAL` becomes a `TypeError` (with `code`, without an own `name`);
 *   unmapped codes stay plain `Error` (with `code`).
 */

import { constants as osConstants } from "node:os";

export class NotFound extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NotFound";
  }
}
export class PermissionDenied extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "PermissionDenied";
  }
}
export class ConnectionRefused extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "ConnectionRefused";
  }
}
export class ConnectionReset extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "ConnectionReset";
  }
}
export class ConnectionAborted extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "ConnectionAborted";
  }
}
export class NotConnected extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NotConnected";
  }
}
export class AddrInUse extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "AddrInUse";
  }
}
export class AddrNotAvailable extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "AddrNotAvailable";
  }
}
export class BrokenPipe extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "BrokenPipe";
  }
}
export class AlreadyExists extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "AlreadyExists";
  }
}
export class InvalidData extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "InvalidData";
  }
}
export class TimedOut extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "TimedOut";
  }
}
export class Interrupted extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "Interrupted";
  }
}
export class WriteZero extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "WriteZero";
  }
}
export class WouldBlock extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "WouldBlock";
  }
}
export class UnexpectedEof extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "UnexpectedEof";
  }
}
export class BadResource extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "BadResource";
  }
}
export class Http extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "Http";
  }
}
export class Busy extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "Busy";
  }
}
export class NotSupported extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NotSupported";
  }
}
export class FilesystemLoop extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "FilesystemLoop";
  }
}
export class IsADirectory extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "IsADirectory";
  }
}
export class NetworkUnreachable extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NetworkUnreachable";
  }
}
export class NotADirectory extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NotADirectory";
  }
}
export class NotCapable extends Error {
  constructor(msg?: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.name = "NotCapable";
  }
}

/** Every `Deno.errors` member, in Deno 2.9.8's key order. */
export const errorClasses = {
  NotFound,
  PermissionDenied,
  ConnectionRefused,
  ConnectionReset,
  ConnectionAborted,
  NotConnected,
  AddrInUse,
  AddrNotAvailable,
  BrokenPipe,
  AlreadyExists,
  InvalidData,
  TimedOut,
  Interrupted,
  WriteZero,
  WouldBlock,
  UnexpectedEof,
  BadResource,
  Http,
  Busy,
  NotSupported,
  FilesystemLoop,
  IsADirectory,
  NetworkUnreachable,
  NotADirectory,
  NotCapable,
} as const;

export type DenoErrors = typeof errorClasses;
export type DenoErrorName = keyof DenoErrors;

/**
 * Creates a fresh `Deno.errors` object. Deno's is an ordinary mutable object,
 * so each installed namespace gets its own copy (the classes are shared).
 */
export function createErrorsNamespace(): DenoErrors {
  return { ...errorClasses };
}

/** The `Deno.errors` object for the module-level `Deno` namespace. */
export const errors: DenoErrors = createErrorsNamespace();

type ErrorCtor = new (msg?: string, opts?: ErrorOptions) => Error;

/**
 * errno code → error class. `EINVAL` is handled separately. EBADF is
 * not here: Deno 2.9.8 raises it as a plain `Error` (Rust's `io::ErrorKind`
 * has no kind for it), and `BadResource` is only for Deno's own resource
 * table ("Bad resource ID"), which buno throws itself.
 */
const CODE_TO_CLASS: Readonly<Record<string, ErrorCtor>> = {
  ENOENT: NotFound,
  ESRCH: NotFound,
  EACCES: PermissionDenied,
  EPERM: PermissionDenied,
  EEXIST: AlreadyExists,
  ENOTDIR: NotADirectory,
  EISDIR: IsADirectory,
  ELOOP: FilesystemLoop,
  EADDRINUSE: AddrInUse,
  EADDRNOTAVAIL: AddrNotAvailable,
  ECONNREFUSED: ConnectionRefused,
  ECONNRESET: ConnectionReset,
  ECONNABORTED: ConnectionAborted,
  ENOTCONN: NotConnected,
  EPIPE: BrokenPipe,
  ETIMEDOUT: TimedOut,
  EBUSY: Busy,
  EAGAIN: WouldBlock,
  EWOULDBLOCK: WouldBlock,
  ENETUNREACH: NetworkUnreachable,
  EINTR: Interrupted,
  ENOTSUP: NotSupported,
  EOPNOTSUPP: NotSupported,
  ENOSYS: NotSupported,
};

/** Returns the `Deno.errors` class (or `TypeError`/`Error`) an errno code maps to. */
export function errorClassForCode(code: string): ErrorCtor {
  if (code === "EINVAL") return TypeError;
  return CODE_TO_CLASS[code] ?? Error;
}

/**
 * `strerror(3)` text, which is what Deno prints (Rust's `io::Error` Display
 * calls `strerror_r`). glibc wording, with macOS overrides below. Exact text
 * for rare errnos is best-effort.
 */
const GLIBC_STRERROR: Readonly<Record<string, string>> = {
  EPERM: "Operation not permitted",
  ENOENT: "No such file or directory",
  ESRCH: "No such process",
  EINTR: "Interrupted system call",
  EIO: "Input/output error",
  ENXIO: "No such device or address",
  E2BIG: "Argument list too long",
  ENOEXEC: "Exec format error",
  EBADF: "Bad file descriptor",
  ECHILD: "No child processes",
  EAGAIN: "Resource temporarily unavailable",
  EWOULDBLOCK: "Resource temporarily unavailable",
  ENOMEM: "Cannot allocate memory",
  EACCES: "Permission denied",
  EFAULT: "Bad address",
  EBUSY: "Device or resource busy",
  EEXIST: "File exists",
  EXDEV: "Invalid cross-device link",
  ENODEV: "No such device",
  ENOTDIR: "Not a directory",
  EISDIR: "Is a directory",
  EINVAL: "Invalid argument",
  ENFILE: "Too many open files in system",
  EMFILE: "Too many open files",
  ENOTTY: "Inappropriate ioctl for device",
  ETXTBSY: "Text file busy",
  EFBIG: "File too large",
  ENOSPC: "No space left on device",
  ESPIPE: "Illegal seek",
  EROFS: "Read-only file system",
  EMLINK: "Too many links",
  EPIPE: "Broken pipe",
  EDEADLK: "Resource deadlock avoided",
  ENAMETOOLONG: "File name too long",
  ENOLCK: "No locks available",
  ENOSYS: "Function not implemented",
  ENOTEMPTY: "Directory not empty",
  ELOOP: "Too many levels of symbolic links",
  ENOTSOCK: "Socket operation on non-socket",
  EMSGSIZE: "Message too long",
  EPROTONOSUPPORT: "Protocol not supported",
  ENOTSUP: "Operation not supported",
  EOPNOTSUPP: "Operation not supported",
  EAFNOSUPPORT: "Address family not supported by protocol",
  EADDRINUSE: "Address already in use",
  EADDRNOTAVAIL: "Cannot assign requested address",
  ENETDOWN: "Network is down",
  ENETUNREACH: "Network is unreachable",
  ECONNABORTED: "Software caused connection abort",
  ECONNRESET: "Connection reset by peer",
  ENOBUFS: "No buffer space available",
  EISCONN: "Transport endpoint is already connected",
  ENOTCONN: "Transport endpoint is not connected",
  ETIMEDOUT: "Connection timed out",
  ECONNREFUSED: "Connection refused",
  EHOSTUNREACH: "No route to host",
  EALREADY: "Operation already in progress",
  EINPROGRESS: "Operation now in progress",
  ECANCELED: "Operation canceled",
};

const DARWIN_STRERROR: Readonly<Record<string, string>> = {
  EBUSY: "Resource busy",
  EXDEV: "Cross-device link",
  ENODEV: "Operation not supported by device",
  EADDRNOTAVAIL: "Can't assign requested address",
  EISCONN: "Socket is already connected",
  ENOTCONN: "Socket is not connected",
  ETIMEDOUT: "Operation timed out",
  EAFNOSUPPORT: "Address family not supported by protocol family",
  ECANCELED: "Operation canceled",
};

/**
 * Windows: Deno prints the Win32 `FormatMessageW` text and the Win32 error
 * number, while Bun (libuv) only reports the POSIX-style code. Best-effort
 * mapping from code to the most common Win32 error.
 */
const WINDOWS_ERRORS: Readonly<Record<string, readonly [number, string]>> = {
  ENOENT: [2, "The system cannot find the file specified."],
  EACCES: [5, "Access is denied."],
  EPERM: [5, "Access is denied."],
  EBADF: [6, "The handle is invalid."],
  EXDEV: [17, "The system cannot move the file to a different disk drive."],
  EBUSY: [32, "The process cannot access the file because it is being used by another process."],
  EINVAL: [87, "The parameter is incorrect."],
  ENOTEMPTY: [145, "The directory is not empty."],
  EEXIST: [183, "Cannot create a file when that file already exists."],
  EPIPE: [232, "The pipe is being closed."],
  ENOTDIR: [267, "The directory name is invalid."],
  ELOOP: [1921, "The name of the file cannot be resolved by the system."],
  EAGAIN: [10035, "A non-blocking socket operation could not be completed immediately."],
  EWOULDBLOCK: [10035, "A non-blocking socket operation could not be completed immediately."],
  EADDRINUSE: [10048, "Only one usage of each socket address (protocol/network address/port) is normally permitted."],
  EADDRNOTAVAIL: [10049, "The requested address is not valid in its context."],
  ENETUNREACH: [10051, "A socket operation was attempted to an unreachable network."],
  ECONNABORTED: [10053, "An established connection was aborted by the software in your host machine."],
  ECONNRESET: [10054, "An existing connection was forcibly closed by the remote host."],
  ENOTCONN: [10057, "A request to send or receive data was disallowed because the socket is not connected and (when sending on a datagram socket using a sendto call) no address was supplied."],
  ETIMEDOUT: [10060, "A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond."],
  ECONNREFUSED: [10061, "No connection could be made because the target machine actively refused it."],
};

/**
 * Windows: the `code` Deno reports differs from libuv's for some Win32
 * errors. Measured on Deno 2.9.8 (windows-latest CI): `readDir` on a file
 * fails with Win32 error 267 and class `NotADirectory`, but `code: "ENOENT"`,
 * where Bun reports `ENOTDIR`.
 */
const WINDOWS_DENO_CODE: Readonly<Record<string, string>> = {
  ENOTDIR: "ENOENT",
};

const platform = process.platform;

/** Platform errno number for a code (`os error <n>` in Deno messages). */
export function errnoForCode(code: string, fallback?: number): number | undefined {
  if (platform === "win32") {
    const win = WINDOWS_ERRORS[code];
    if (win) return win[0];
  }
  const n = (osConstants.errno as Record<string, number | undefined>)[code];
  if (typeof n === "number") return n;
  return typeof fallback === "number" ? Math.abs(fallback) : undefined;
}

/** Human-readable description of an errno code, as Deno would print it. */
export function describeCode(code: string): string {
  if (platform === "win32") {
    const win = WINDOWS_ERRORS[code];
    if (win) return win[1];
  } else if (platform === "darwin") {
    const mac = DARWIN_STRERROR[code];
    if (mac) return mac;
  }
  return GLIBC_STRERROR[code] ?? code;
}

/** Formats a Deno-style OS error message. */
export function formatOsErrorMessage(
  code: string,
  op?: string,
  path?: string | URL,
  dest?: string | URL,
  errno?: number,
): string {
  const n = errnoForCode(code, errno);
  let msg = n === undefined ? describeCode(code) : `${describeCode(code)} (os error ${n})`;
  if (op) {
    msg += `: ${op}`;
    if (path !== undefined) {
      msg += ` '${displayPath(path)}'`;
      if (dest !== undefined) msg += ` -> '${displayPath(dest)}'`;
    }
  }
  return msg;
}

function displayPath(p: string | URL): string {
  if (typeof p === "string") return p;
  try {
    return pathFromURL(p);
  } catch {
    return p.href;
  }
}

interface ErrnoLike {
  code: string;
  errno?: number;
}

/** Errors produced by `mapError`, so a second pass returns them unchanged. */
const mappedErrors = new WeakSet<object>();

const denoErrorClasses: readonly ErrorCtor[] = Object.values(errorClasses);

function isDenoError(err: object): boolean {
  return denoErrorClasses.some((C) => err instanceof C);
}

function isErrnoLike(err: unknown): err is ErrnoLike {
  return (
    typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string" &&
    /^E[A-Z0-9]+$/.test((err as { code: string }).code)
  );
}

/**
 * `setRaw` on something that is not a terminal. Measured on Deno 2.9.8
 * (Linux), for `Deno.stdin` and for an `FsFile`: `BadResource` "ENOTTY: Not a
 * typewriter", the errno's name and its description; other Unix systems
 * describe ENOTTY as "Inappropriate ioctl for device". Windows has no such
 * errno there, so it keeps the mapped OS error.
 */
export function notATerminal(): Error {
  if (process.platform === "win32") return mapError(Object.assign(new Error("ENOTTY"), { code: "ENOTTY" })) as Error;
  return new BadResource(`ENOTTY: ${process.platform === "linux" ? "Not a typewriter" : "Inappropriate ioctl for device"}`);
}

/**
 * Translates a Node/Bun `ErrnoException` into the error Deno would throw for
 * the same failure. Errors that are not errno exceptions (including errors
 * that are already `Deno.errors.*`) are returned unchanged.
 *
 * @param err   The caught error.
 * @param op    Deno's op name for the message suffix (`"stat"`, `"readfile"`,
 *              `"writefile"`, `"readdir"`, `"mkdir"`, `"remove"`, `"copy"`,
 *              `"rename"`, `"link"`, `"symlink"`, `"chdir"`, …). Omit for
 *              network errors, which Deno reports without a suffix.
 * @param path  The path operated on, as the caller passed it. Not read from
 *              `err.path`: Bun fills `path`/`dest` inconsistently (its
 *              `process.chdir` error sets `dest` equal to `path`).
 * @param dest  The second path of two-path ops (`copy`, `rename`, `link`,
 *              `symlink`).
 */
export function mapError(
  err: unknown,
  op?: string,
  path?: string | URL,
  dest?: string | URL,
): unknown {
  // A mapped error carries an errno `code` too (on Windows ENOTDIR becomes
  // "ENOENT"); mapping it again would rewrite its message and class.
  if (!isErrnoLike(err) || mappedErrors.has(err) || isDenoError(err)) return err;
  const { code } = err;
  const message = formatOsErrorMessage(code, op, path, dest, err.errno);
  const Ctor = errorClassForCode(code);
  const mapped = new Ctor(message) as Error & { code?: string };
  mapped.code = platform === "win32" ? (WINDOWS_DENO_CODE[code] ?? code) : code;
  mappedErrors.add(mapped);
  return mapped;
}

/**
 * Converts a `string | URL` path argument to a string path, with Deno's
 * validation: non-`file:` URLs throw `TypeError("Must be a file URL")` and
 * `file:` URLs with a host (outside Windows UNC paths) throw
 * `TypeError("Host must be empty")`.
 */
export function pathFromURL(pathOrUrl: string | URL): string {
  if (pathOrUrl instanceof URL) {
    if (pathOrUrl.protocol !== "file:") {
      throw new TypeError("Must be a file URL");
    }
    return platform === "win32" ? pathFromURLWin32(pathOrUrl) : pathFromURLPosix(pathOrUrl);
  }
  return pathOrUrl;
}

// Deno decodes percent-escapes but leaves malformed ones (`%zz`) as-is.
const PERCENT_RE = /%(?![0-9A-Fa-f]{2})/g;

function pathFromURLPosix(url: URL): string {
  if (url.hostname !== "") {
    throw new TypeError("Host must be empty");
  }
  return decodeURIComponent(url.pathname.replace(PERCENT_RE, "%25"));
}

/**
 * Deno's `pathFromURLWin32` (runtime/js/06_util.js). Unlike Node's
 * `fileURLToPath`, it accepts encoded separators (`%2F`) and drive-less
 * paths (`file:///foo` → `\foo`).
 */
function pathFromURLWin32(url: URL): string {
  let p = url.pathname.replace(/^\/*([A-Za-z]:)(\/|$)/, "$1/");
  p = p.replace(/\//g, "\\");
  p = p.replace(PERCENT_RE, "%25");
  let path = decodeURIComponent(p);
  if (url.hostname !== "") {
    path = `\\\\${url.hostname}${path}`;
  }
  return path;
}

/** Alias kept for adapters that read better with a verb. */
export const toPathString = pathFromURL;

/** Deno's default abort reason: `DOMException("The signal has been aborted", "AbortError")`. */
export function createAbortError(message = "The signal has been aborted"): DOMException {
  return new DOMException(message, "AbortError");
}

/** The rejection value Deno uses for an aborted signal: its reason, or a default `AbortError`. */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? createAbortError();
}

/** Throws the signal's abort reason if it has been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined | null): void {
  if (signal?.aborted) throw abortReason(signal);
}
