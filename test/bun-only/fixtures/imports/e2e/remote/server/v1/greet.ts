import { punctuate } from "./util.ts";

export function greet(who: string): string {
  return punctuate(`hello, ${who}`);
}
