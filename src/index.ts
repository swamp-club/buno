/**
 * buno — a `Deno.*` compatibility shim for Bun.
 *
 * `import { Deno } from "@swamp-club/buno"` gives the namespace without touching
 * globals; `import "@swamp-club/buno/polyfill"` (or `bun --preload @swamp-club/buno/polyfill`)
 * installs it on `globalThis`.
 */

import pkg from "../package.json" with { type: "json" };

export {
  createDenoNamespace,
  Deno,
  env,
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

/** True: the running `Deno` namespace is buno's. */
export const isBuno = true;

/** buno's own version; `Deno.version.deno` stays the reference Deno semver. */
export const bunoVersion: string = pkg.version;
