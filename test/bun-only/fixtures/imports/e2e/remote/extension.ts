// An extension importing a remote TypeScript module. __REMOTE_ORIGIN__ is
// replaced with the local test server's origin when the fixture is copied.
// /redirect/greet.ts redirects to /v1/greet.ts, whose "./util.ts" must
// resolve against the final URL (/redirect/util.ts is a decoy).

import { z } from "npm:zod@4";
import { greet } from "__REMOTE_ORIGIN__/redirect/greet.ts";

export const model = {
  type: "@test/remote-import",
  version: "2026.12.07.1",
  globalArguments: z.object({}),
  methods: {
    hello: {
      description: "Greets through the remote module",
      arguments: z.object({ who: z.string() }),
      execute: (args: { who: string }) => Promise.resolve({ text: greet(args.who) }),
    },
  },
};

export const greeting: string = greet("bun");
