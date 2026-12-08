/**
 * `rmSync` with a retry loop for Windows' transient locks.
 *
 * Windows keeps an executable locked briefly after it exits (and Defender
 * scans a freshly built or freshly run one), so deleting it right away fails
 * with EBUSY/EPERM; a directory whose child is still pending deletion fails
 * with ENOTEMPTY. Node's `rmSync({ maxRetries, retryDelay })` exists for
 * exactly this, but Bun 1.4.5 ignores both options. Measured on Linux with a
 * tmpfs mounted inside the directory (rmdir → EBUSY) under `unshare -rm`:
 * Bun throws EBUSY after ~1 ms with and without
 * `{ maxRetries: 3, retryDelay: 300 }`, Node 26 throws after ~1000 ms. So
 * the retry has to be written out.
 */

import { rmSync } from "node:fs";

/** Error codes worth retrying: Windows' transient locks and pending deletes. */
const TRANSIENT = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

export interface RemoveOptions {
  recursive?: boolean;
  /** Attempts in all (default 10). */
  attempts?: number;
  /** Delay between attempts in ms (default 300). */
  delayMs?: number;
}

/**
 * `rmSync(path, { force: true, recursive })`, retried on transient errors.
 * Throws the last error once the attempts run out, or at once for any other
 * error. A missing path is not an error (`force`).
 */
export function removeRetrying(path: string, opts: RemoveOptions = {}): void {
  const { recursive = false, attempts = 10, delayMs = 300 } = opts;
  for (let i = 1;; i++) {
    try {
      rmSync(path, { recursive, force: true });
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (i >= attempts || !TRANSIENT.has(code)) throw e;
      Bun.sleepSync(delayMs);
    }
  }
}

/**
 * Best-effort cleanup: `removeRetrying(path, { recursive: true })` that
 * only warns on failure, for temp dirs whose removal must not change a
 * verdict. Returns whether the path is gone.
 */
export function removeBestEffort(path: string, opts: Omit<RemoveOptions, "recursive"> = {}): boolean {
  try {
    removeRetrying(path, { ...opts, recursive: true });
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    console.warn(`warning: could not remove ${path}: ${err.code ?? err.message}`);
    return false;
  }
}
