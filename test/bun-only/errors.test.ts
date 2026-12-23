import { describe, expect, test } from "bun:test";
import {
  abortReason,
  createAbortError,
  errorClassForCode,
  errors,
  formatOsErrorMessage,
  mapError,
  NotFound,
  pathFromURL,
  throwIfAborted,
} from "../../src/errors.ts";
import { Deno } from "../../src/index.ts";
import { mapSocketError } from "../../src/net/conn.ts";

describe("mapError", () => {
  test("returns non-errno values unchanged", () => {
    const plain = new Error("x");
    expect(mapError(plain, "stat", "/x")).toBe(plain);
    const already = new NotFound("y");
    expect(mapError(already, "stat", "/x")).toBe(already);
    expect(mapError("str")).toBe("str");
    expect(mapError(null)).toBe(null);
    expect(mapError({ code: "ERR_INVALID_ARG_TYPE" })).toEqual({ code: "ERR_INVALID_ARG_TYPE" });
    for (const code of ["ENOTDIR", "EINVAL", "EXDEV"]) {
      const mapped = mapError({ code }, "readdir", "/a");
      expect(mapError(mapped, "stat", "/b")).toBe(mapped);
    }
  });

  test("maps every documented code to its class", () => {
    const table: Record<string, string> = {
      ENOENT: "NotFound",
      ESRCH: "NotFound",
      EACCES: "PermissionDenied",
      EPERM: "PermissionDenied",
      EEXIST: "AlreadyExists",
      ENOTDIR: "NotADirectory",
      EISDIR: "IsADirectory",
      ELOOP: "FilesystemLoop",
      EADDRINUSE: "AddrInUse",
      EADDRNOTAVAIL: "AddrNotAvailable",
      ECONNREFUSED: "ConnectionRefused",
      ECONNRESET: "ConnectionReset",
      ECONNABORTED: "ConnectionAborted",
      ENOTCONN: "NotConnected",
      EPIPE: "BrokenPipe",
      ETIMEDOUT: "TimedOut",
      EBADF: "Error",
      EBUSY: "Busy",
      EAGAIN: "WouldBlock",
      EWOULDBLOCK: "WouldBlock",
      ENETUNREACH: "NetworkUnreachable",
      EINTR: "Interrupted",
      ENOTSUP: "NotSupported",
      ENOSYS: "NotSupported",
      EINVAL: "TypeError",
      ENOTEMPTY: "Error",
      EXDEV: "Error",
    };
    for (const [code, cls] of Object.entries(table)) {
      const e = mapError({ code, errno: -1 }, "op", "/p") as Error & { code: string };
      expect(e.constructor.name).toBe(cls);
      // Deno on Windows reports Win32 error 267 (ENOTDIR) with code ENOENT.
      const expectedCode = process.platform === "win32" && code === "ENOTDIR" ? "ENOENT" : code;
      expect(e.code).toBe(expectedCode);
      expect(errorClassForCode(code).name).toBe(cls);
    }
  });

  test("own name only on Deno.errors classes", () => {
    const nf = mapError({ code: "ENOENT" }, "stat", "/x") as Error;
    expect(Object.hasOwn(nf, "name")).toBe(true);
    const te = mapError({ code: "EINVAL" }, "readlink", "/x") as Error;
    expect(Object.hasOwn(te, "name")).toBe(false);
    expect(te).toBeInstanceOf(TypeError);
  });

  test.if(process.platform === "linux")("message formats (Linux)", () => {
    expect(formatOsErrorMessage("ENOENT", "stat", "/x")).toBe(
      "No such file or directory (os error 2): stat '/x'",
    );
    expect(formatOsErrorMessage("ENOENT", "rename", "/a", "/b")).toBe(
      "No such file or directory (os error 2): rename '/a' -> '/b'",
    );
    expect(formatOsErrorMessage("ECONNREFUSED")).toBe("Connection refused (os error 111)");
    expect(formatOsErrorMessage("ENOENT", "stat", new URL("file:///tmp/a%20b"))).toBe(
      "No such file or directory (os error 2): stat '/tmp/a b'",
    );
  });
});

describe("pathFromURL", () => {
  test("strings pass through", () => {
    expect(pathFromURL("rel/path")).toBe("rel/path");
  });
  test("rejects non-file URLs", () => {
    expect(() => pathFromURL(new URL("http://x/y"))).toThrow(new TypeError("Must be a file URL"));
  });
  test.if(process.platform !== "win32")("POSIX decoding and host check", () => {
    expect(pathFromURL(new URL("file:///tmp/a%20b%zz"))).toBe("/tmp/a b%zz");
    expect(() => pathFromURL(new URL("file://host/x"))).toThrow(new TypeError("Host must be empty"));
  });
});

describe("mapSocketError", () => {
  // No test can count on a name server that does not answer.
  test.skipIf(process.platform === "win32")("a name server that does not answer is no unknown name", () => {
    const message = (code: string) => (mapSocketError({ code }) as Error).message;
    const failed = "failed to lookup address information: ";
    expect(message("EAI_AGAIN")).toBe(`${failed}Temporary failure in name resolution`);
    expect(message("ENOTFOUND")).toStartWith(failed);
    expect(message("ENOTFOUND")).not.toBe(message("EAI_AGAIN"));
    expect(mapSocketError({ code: "ECONNREFUSED" })).toBeInstanceOf(errors.ConnectionRefused);
  });
});

describe("abort helpers", () => {
  test("default AbortError matches Deno", () => {
    const e = createAbortError();
    expect(e).toBeInstanceOf(DOMException);
    expect(e.name).toBe("AbortError");
    expect(e.message).toBe("The signal has been aborted");
  });
  test("abortReason and throwIfAborted use the signal reason", () => {
    const c = new AbortController();
    throwIfAborted(c.signal);
    const reason = new Error("why");
    c.abort(reason);
    expect(abortReason(c.signal)).toBe(reason);
    expect(() => throwIfAborted(c.signal)).toThrow(reason);
  });
});

describe("namespace wiring", () => {
  test("Deno.errors is its own mutable copy of the shared classes", () => {
    expect(Deno.errors).not.toBe(errors);
    expect(Deno.errors.NotFound).toBe(errors.NotFound);
  });
});
