/**
 * `@swamp-club/buno/imports`: side-effect entry that registers the Deno import plugin for
 * this process. It exports nothing; the API (createDenoImportsPlugin,
 * prepareExtensionDeps, syncProject, prefetchRemote, …) is `@swamp-club/buno/imports/api`,
 * which registers nothing.
 *
 * Use as `bun --preload @swamp-club/buno/imports`. When the code also needs `Deno.*`,
 * preload this first: `bun --preload @swamp-club/buno/imports --preload @swamp-club/buno/polyfill`.
 * The polyfill's `load` event timer imports `Bun.main`, which can start
 * loading the entry before a later preload has registered the plugin.
 * Under `bun test` (no `load` timer) the order does not matter.
 *
 * Discovery walks up from the main module's directory (as `deno run` does;
 * under `bun test`, from the working directory, as `deno test` does) to the
 * nearest deno.json / deno.jsonc. Environment:
 * - `BUNO_DENO_CONFIG`: a config path, or `none` to use no config
 * - `BUNO_IMPORTS_CACHE_DIR`: the installer's cache directory (alias map);
 *   a package an import reaches that is not prepared is installed into it
 * - `BUNO_PACKAGE_CACHE_DIR`: where such packages are installed when
 *   `BUNO_IMPORTS_CACHE_DIR` is unset (default: a per-user cache, `buno/npm`
 *   under the OS cache directory)
 * - `BUNO_REMOTE_CACHE_DIR`: the remote module cache directory (default: a
 *   per-user cache, `buno/remote` under the OS cache directory)
 * - `BUNO_ALLOW_REMOTE`: http(s) imports are fetched, and missing packages
 *   installed, by default, as in Deno; `cache-only` serves only cached
 *   modules and prepared (or earlier installed) packages, `0` / `false` forbids remote modules (and
 *   installs)
 */

import { rmSync } from "node:fs";
import { optionsFromEnv, registerDenoImportsPlugin } from "./imports/mod.ts";

// A `deno eval` child of Deno.execPath() (src/command.ts) removes the file
// holding its code when it exits: a parent that exits first leaves it, as
// this process may not have read it yet.
const evalFile = process.env.BUNO_DENO_EVAL_FILE;
if (evalFile) {
  delete process.env.BUNO_DENO_EVAL_FILE;
  process.on("exit", () => {
    try {
      rmSync(evalFile, { force: true });
    } catch {
      // ignore
    }
  });
}

registerDenoImportsPlugin(optionsFromEnv());
