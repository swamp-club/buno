/**
 * `makeTempDir*`, `makeTempFile*`.
 *
 * Measured on Deno 2.9.8: the name is `prefix + random u64 in hex + suffix`,
 * unpadded (16 digits 15 times in 16, sometimes fewer),
 * joined onto `dir` (default: the OS temp directory; a relative `dir` gives
 * a relative result); modes are 0o700 (dir) and 0o600 (file); errors use the
 * ops `tmpdir` / `tmpfile` with no path. Node's `mkdtemp` has no `suffix`,
 * so names are generated here and retried on `EEXIST`.
 */

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { rustDebugString } from "../env.ts";
import { mapError } from "../errors.ts";
import { isWindows, toPath } from "./_util.ts";

export interface MakeTempOptions {
  dir?: string;
  prefix?: string;
  suffix?: string;
}

const MAX_TRIES = 128;

/** Deno rejects characters that are invalid in a file name on any platform. */
function checkAffix(value: string | undefined, isSuffix: boolean): void {
  if (value === undefined) return;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      throw new Error(`Invalid control character in prefix or suffix: ${rustDebugString(ch)}`);
    }
    if ('/\\*?"<>|:'.includes(ch)) {
      throw new Error(`Invalid character in prefix or suffix: ${rustDebugString(ch)}`);
    }
  }
  if (isWindows && isSuffix && /[ .]$/.test(value)) {
    throw new Error(`Invalid trailing character in suffix: ${rustDebugString(value.slice(-1))}`);
  }
}

/**
 * A random u64 from Web Crypto, not node:crypto: importing node:crypto at
 * startup cost about 5 ms (measured on Bun 1.4.5, Linux x64; see
 * scripts/bench-startup.ts).
 */
function randomU64(): bigint {
  const word = new BigUint64Array(1);
  crypto.getRandomValues(word);
  return word[0]!;
}

function candidate(options: MakeTempOptions): string {
  checkAffix(options.prefix, false);
  checkAffix(options.suffix, true);
  const dir = options.dir === undefined ? tmpdir() : toPath(options.dir, "tmpdir");
  const unique = randomU64().toString(16);
  const name = `${options.prefix ?? ""}${unique}${options.suffix ?? ""}`;
  if (dir === "") return name;
  return dir.endsWith(sep) || dir.endsWith("/") ? dir + name : dir + sep + name;
}

function exists(err: unknown): boolean {
  return (err as { code?: string }).code === "EEXIST";
}

export function makeTempDirSync(options: MakeTempOptions = {}): string {
  for (let i = 0;; i++) {
    const p = candidate(options);
    try {
      fs.mkdirSync(p, { mode: 0o700 });
      return p;
    } catch (err) {
      if (exists(err) && i < MAX_TRIES) continue;
      throw mapError(err, "tmpdir");
    }
  }
}

export async function makeTempDir(options: MakeTempOptions = {}): Promise<string> {
  for (let i = 0;; i++) {
    const p = candidate(options);
    try {
      await fs.promises.mkdir(p, { mode: 0o700 });
      return p;
    } catch (err) {
      if (exists(err) && i < MAX_TRIES) continue;
      throw mapError(err, "tmpdir");
    }
  }
}

const CREATE_NEW = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;

export function makeTempFileSync(options: MakeTempOptions = {}): string {
  for (let i = 0;; i++) {
    const p = candidate(options);
    try {
      fs.closeSync(fs.openSync(p, CREATE_NEW, 0o600));
      return p;
    } catch (err) {
      if (exists(err) && i < MAX_TRIES) continue;
      throw mapError(err, "tmpfile");
    }
  }
}

export async function makeTempFile(options: MakeTempOptions = {}): Promise<string> {
  for (let i = 0;; i++) {
    const p = candidate(options);
    try {
      await (await fs.promises.open(p, CREATE_NEW, 0o600)).close();
      return p;
    } catch (err) {
      if (exists(err) && i < MAX_TRIES) continue;
      throw mapError(err, "tmpfile");
    }
  }
}
