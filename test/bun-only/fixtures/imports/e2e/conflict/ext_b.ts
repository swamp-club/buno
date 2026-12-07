// See ext_a.ts: the same packages at other versions.

import _ from "npm:lodash@4.17.21";
import { format, parse } from "jsr:@std/semver@1.0.5";

export const name = "ext_b";
export const lodash: string = _.VERSION;
export const semver: string = format(parse("4.5.6"));
