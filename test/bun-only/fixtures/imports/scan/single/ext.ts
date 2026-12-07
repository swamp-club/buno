// A single-file extension: inline npm:/jsr: imports, no deno.json anywhere above.
import { version } from "npm:buno-test-isodep@1";
import { extra } from "npm:/buno-test-isodep@1/extra";
import { sub } from "jsr:@fix/dual@2/sub";
import type { Types } from "npm:types-only@1";
import { join } from "node:path";
import { shared } from "npm:zod@4";
export * from "jsr:@fix/reexported@^0.3";
import "https://example.com/remote.ts";

const text = 'import "npm:not-an-import@1"';
const lazy = await import("npm:lazy-pkg@3.1.0");
export const all: unknown[] = [version, extra, sub, join, shared, text, lazy];
export type T = Types;
