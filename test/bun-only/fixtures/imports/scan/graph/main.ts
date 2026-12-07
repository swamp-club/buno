// Local graph: static, dynamic, a cycle, a missing file and a JSON import.
import { a } from "./lib/a.ts";
import "./missing.ts";

export const main = "main";
const { b } = await import("./lib/b.ts");
console.log(a, b);
