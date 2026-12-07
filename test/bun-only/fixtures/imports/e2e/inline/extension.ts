// A single-file Swamp-style extension with inline npm: and jsr: imports and
// no deno.json or package.json: scripts/run-extension-bundling.ts copies it
// to a temporary directory, installs its packages with
// prepareExtensionDeps(), bundles it with Bun.build() + buno/imports, and
// runs the bundles with test/swamp-compat/run_bundle.ts.

import { z } from "npm:zod@4";
import { basename, join } from "jsr:@std/path@^1.1.4";
import { toPascalCase } from "jsr:/@std/text@1/to-pascal-case";

const GlobalArgs = z.object({ name: z.string().min(1) });

export const model = {
  type: "@test/inline-deps",
  version: "2026.12.07.1",
  globalArguments: GlobalArgs,
  methods: {
    describe: {
      description: "Uses every inline import once",
      arguments: z.object({ file: z.string() }),
      execute: (args: { file: string }, context: { globalArgs: z.infer<typeof GlobalArgs> }) => {
        return Promise.resolve({
          title: toPascalCase(context.globalArgs.name),
          file: basename(join("/data", args.file)),
        });
      },
    },
  },
};
