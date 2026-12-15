import { conformance } from "./_helper.ts";

conformance("b");
// The helper's name again, registered by this file itself.
Deno.test("shared name", () => {});
