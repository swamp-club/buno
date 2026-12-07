import { version } from "buno-test-isodep";
import { extra } from "buno-test-isodep/extra";
import { version as v2 } from "iso2";
import { sub } from "@fix/dual/sub";
import { greet } from "greet";
import { lib } from "#lib/lib.ts";
import { util } from "@fix/core/util";
import { tool } from "@fix/tool";
import { lazy } from "npm:lazy-pkg@3.1.0";
export { scanned } from "jsr:@fix/scanned@^0.4";

console.log(JSON.stringify({ version, extra, v2, sub, greet, lib, util, tool, lazy }));
