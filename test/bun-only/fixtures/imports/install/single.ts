// Two versions of one npm package and of one jsr package in a single file,
// plus a dynamically imported local module.
import { version as v1 } from "npm:buno-test-isodep@1";
import { extra as e1 } from "npm:buno-test-isodep@1/extra";
import { version as v2 } from "npm:buno-test-isodep@2.0.0";
import { dual as d1 } from "jsr:@fix/dual@1";
import { dual as d2 } from "jsr:@fix/dual@2.0.0";
import { sub as s2 } from "jsr:@fix/dual@2.0.0/sub";

const { late } = await import("./late.ts");
console.log(JSON.stringify({ v1, e1, v2, d1, d2, s2, late }));
