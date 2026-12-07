// Run by test/bun-only/test_hooks.test.ts under `bun test`: after a preload
// that calls Deno.test (registers.preload.ts), and with --rerun-each.
import { FakeTime } from "@std/testing/time";

Deno.test.beforeAll(() => {
  console.log("BEFOREALL");
});

Deno.test({
  // Deno's timeout is not a timer the test can advance.
  name: "fake time moved past the timeout does not time the test out",
  timeout: 5_000,
  async fn() {
    const time = new FakeTime();
    try {
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 10_000);
      await time.tickAsync(10_000);
      if (!fired) throw new Error("the fake timer did not fire");
    } finally {
      time.restore();
    }
  },
});

Deno.test("test and step functions are called without a receiver", async function (this: unknown, t) {
  if (this !== undefined) throw new Error(`test this: ${typeof this}`);
  const ok = await t.step({
    name: "step",
    fn(this: unknown) {
      if (this !== undefined) throw new Error(`step this: ${typeof this}`);
    },
  });
  if (!ok) throw new Error("the step failed");
});
