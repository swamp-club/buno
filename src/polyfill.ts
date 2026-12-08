/// <reference path="./types/deno.d.ts" />
/**
 * Side-effect entry: installs `globalThis.Deno` with the default patches.
 * Use as `bun --preload buno/polyfill` or `import "buno/polyfill"`.
 *
 * The reference above brings the global `Deno` types (src/types/deno.d.ts,
 * generated from `deno types`) to any program that imports this module, so
 * `import "buno/polyfill"` gives both the global and its types.
 */
import { installDenoGlobal } from "./deno.ts";

installDenoGlobal();
