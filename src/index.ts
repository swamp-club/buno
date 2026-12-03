/**
 * buno — a `Deno.*` compatibility shim for Bun (item 46 §5.2).
 *
 * `import { Deno } from "buno"` gives the namespace without touching
 * globals; `import "buno/polyfill"` (or `bun --preload buno/polyfill`)
 * installs it on `globalThis`.
 */

import pkg from "../package.json" with { type: "json" };

export {
  createDenoNamespace,
  Deno,
  installDenoGlobal,
  uninstallDenoGlobal,
} from "./deno.ts";
export type {
  DenoBuild,
  DenoEnv,
  DenoNamespace,
  DenoShim,
  DenoVersion,
  InstallOptions,
  PermissionPolicy,
} from "./deno.ts";
export { env } from "./env.ts";

/** True: the running `Deno` namespace is buno's (item 46 §8.3 decision 4). */
export const isBuno = true;

/** buno's own version; `Deno.version.deno` stays the reference Deno semver. */
export const bunoVersion: string = pkg.version;
