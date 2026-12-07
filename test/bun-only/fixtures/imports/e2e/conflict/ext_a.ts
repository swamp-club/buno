// Two extensions that need different versions of the same packages
// (lodash 4.17.20 vs 4.17.21, @std/semver 1.0.0 vs 1.0.5). Installed into one
// shared cache under version-isolated aliases, both load in one process.

import _ from "npm:lodash@4.17.20";
import { format, parse } from "jsr:@std/semver@1.0.0";

export const name = "ext_a";
export const lodash: string = _.VERSION;
export const semver: string = format(parse("1.2.3"));
