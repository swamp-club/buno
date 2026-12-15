// Registers tests for the file that imports it: Deno's JUnit files them under
// this module, Bun under the test file.
export function conformance(label: string): void {
  Deno.test("shared name", () => {});
  Deno.test(`${label} steps`, async (t) => {
    await t.step("s # 1", () => {});
  });
}
