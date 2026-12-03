/**
 * Side-effect entry: installs `globalThis.Deno` with the default patches.
 * Use as `bun --preload buno/polyfill` or `import "buno/polyfill"`.
 */
import { installDenoGlobal } from "./deno.ts";

installDenoGlobal();
