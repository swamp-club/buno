import { a } from "./ext_a/mod.ts";
import { b, sub } from "./ext_b/mod.ts";

const untouched = "npm:isodep@1";
console.log(JSON.stringify({ a, b: { ...b, sub }, untouched }));
