// The pure halves of the API census (scripts/lib/api-census.ts) and the
// method sweep (scripts/lib/method-diff.ts).

import { describe, expect, test } from "bun:test";
import * as z from "zod";
import { blankStrings, gapsOf, memberStatus, mergeScans, packageName, scanCode } from "../../scripts/lib/api-census.ts";
import {
  clip,
  compareOutcomes,
  errorKind,
  judge,
  maskMessage,
  maskVolatile,
  type MethodOutcome,
  replacePaths,
  sampleFromSchema,
  seededRandom,
} from "../../scripts/lib/method-diff.ts";

describe("api census scan", () => {
  test("counts Deno members and one key below, not comments or strings", () => {
    const s = scanCode(`
      // Deno.exit(1)
      /* Deno.kill */
      const msg = "Deno.openKv is not used";
      const home = Deno.env.get("HOME");
      Deno.env.set("A", "b");
      if (Deno.build.os === "linux") await Deno.readTextFile("/etc/hostname");
      globalThis.Deno?.cwd();
      throw new Deno.errors.NotFound("x");
    `);
    expect(s.deno).toEqual({ env: 2, build: 1, readTextFile: 1, cwd: 1, errors: 1 });
    expect(s.denoPaths).toEqual({ "env.get": 1, "env.set": 1, "build.os": 1, "errors.NotFound": 1 });
    expect(s.dynamicDeno).toBe(0);
  });

  test("destructuring names members; computed keys and aliases are dynamic", () => {
    const s = scanCode(`
      const { readFile, writeFile: wf, ...rest } = Deno;
      const d = Deno;
      Deno["cwd"]();
      const isDeno = typeof Deno !== "undefined";
      console.log(isDeno, d, rest, readFile, wf);
    `);
    expect(s.deno.readFile).toBe(1);
    expect(s.deno.writeFile).toBe(1);
    // ...rest, the alias and the computed key; typeof is not a use.
    expect(s.dynamicDeno).toBe(3);
  });

  test("sorts imports into builtins, packages, hosts and bare names", () => {
    const s = scanCode(`
      import fs from "node:fs/promises";
      import path from "path";
      import { z } from "npm:zod@4";
      import { join } from "jsr:@std/path@1/join";
      import { S3 } from "npm:@aws-sdk/client-s3@3";
      import { x } from "https://deno.land/x/mod@1/mod.ts";
      import { y } from "./local.ts";
      import { q } from "lodash";
      console.log(fs, path, z, join, S3, x, y, q);
    `);
    expect(s.nodeBuiltins).toEqual(["node:fs", "node:path"]);
    expect(s.npm).toEqual(["@aws-sdk/client-s3", "zod"]);
    expect(s.jsr).toEqual(["@std/path"]);
    expect(s.remoteHosts).toEqual(["deno.land"]);
    expect(s.bare).toEqual(["lodash"]);
  });

  test("packageName and blankStrings", () => {
    expect(packageName("@scope/name@1.2.3/sub")).toBe("@scope/name");
    expect(packageName("chalk@5")).toBe("chalk");
    expect(blankStrings(`a("Deno.x", 'Deno.y', "esc\\"aped")`)).toBe(`a("", '', "")`);
  });

  test("merge and gaps: statuses from the README matrix, counted once", () => {
    const direct = scanCode(`Deno.openKv(); Deno.readTextFile("x");`);
    const transitive = mergeScans([direct, scanCode(`Deno.openKv(); Deno.cron("a", "* * * * *", () => {}); Deno.notAThing;`)]);
    expect(transitive.deno.openKv).toBe(2);
    const gaps = gapsOf(direct, transitive);
    expect(memberStatus("readTextFile").status).toBe("yes");
    expect(gaps.map((g) => [g.member, g.status, g.where, g.uses])).toEqual([
      ["cron", "phase4", "transitive", 1],
      ["notAThing", "not-in-deno", "transitive", 1],
      ["openKv", "phase4", "direct", 2],
    ]);
  });
});

describe("method sweep inputs", () => {
  const sample = (schema: z.ZodType) => {
    const value = sampleFromSchema(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as never);
    return { value, valid: schema.safeParse(value).success };
  };

  test("required fields only, fitted to formats, patterns, bounds and enums", () => {
    const s = z.object({
      url: z.url(),
      id: z.uuid(),
      region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
      count: z.number().int().min(3).max(9),
      mode: z.enum(["fast", "slow"]),
      tags: z.array(z.string()).min(2),
      opt: z.string().optional(),
      withDefault: z.string().default("d"),
      nested: z.object({ flag: z.boolean() }),
      either: z.union([z.null(), z.literal("x")]),
    });
    const { value, valid } = sample(s);
    expect(valid).toBe(true);
    expect(value).toMatchObject({ region: "us-east-1", count: 3, mode: "fast", tags: ["test", "test"], nested: { flag: false }, either: "x" });
    expect(value).not.toHaveProperty("opt");
  });

  test("recursive schemas terminate", () => {
    type Node = { name: string; children: Node[] };
    const node: z.ZodType<Node> = z.lazy(() => z.object({ name: z.string(), children: z.array(node) }));
    expect(sample(z.object({ root: node })).valid).toBe(true);
  });
});

const outcome = (o: Partial<MethodOutcome>): MethodOutcome => ({
  type: "@a/b",
  method: "m",
  outcome: "ok",
  resources: [],
  files: [],
  returnValue: null,
  logCount: 0,
  durationMs: 1,
  ...o,
});

describe("method sweep comparison", () => {
  test("offline network failures are one kind under every runtime", () => {
    expect(errorKind("TypeError", "fetch failed")).toBe("network");
    expect(errorKind("Error", "getaddrinfo EAI_AGAIN api.github.com")).toBe("network");
    expect(errorKind("TypeError", "error sending request for url (https://x/): client error (Connect)")).toBe("network");
    expect(errorKind("NotFound", "No such file or directory (os error 2)")).toBe("NotFound");
  });

  test("volatile values and paths are masked", () => {
    expect(maskVolatile({ id: "0b6f6d3e-1c1a-4b6e-9a5e-2f1f4c3b2a10", at: "2026-12-11T10:00:00.123Z", createdAt: 5, started_at: 1, format: "json", n: 3 }))
      .toEqual({ at: "<time>", createdAt: "<volatile>", format: "json", id: "<uuid>", n: 3, started_at: "<volatile>" });
    expect(maskMessage(`ENOENT: no such file '/tmp/x/a.json' at /home/u/a.ts:12`)).toBe("ENOENT: no such file '…' at <path>:N");
    expect(replacePaths<unknown>({ "/w/repo/x": ["/w/repo/y", "/w/home"] }, { "/w/repo": "<repo>", "/w": "<work>" }))
      .toEqual({ "<repo>/x": ["<repo>/y", "<work>/home"] });
    expect(clip("x".repeat(30), 10)).toBe(`${"x".repeat(10)}… (20 more chars)`);
  });

  test("levels: hard for outcomes and what was written, soft for values and messages", () => {
    const ok = outcome({ resources: [{ specName: "s", name: "a", data: { v: 1, at: "2026-01-01T00:00:00Z" } }], returnValue: { n: 1 } });
    expect(compareOutcomes(ok, structuredClone(ok)).level).toBe("same");
    expect(compareOutcomes(ok, outcome({ ...ok, resources: [{ specName: "s", name: "a", data: { v: 1, at: "2027-05-05T00:00:00Z" } }] })).level)
      .toBe("same");
    expect(compareOutcomes(ok, outcome({ ...ok, resources: [{ specName: "s", name: "a", data: { v: 2 } }] }))).toEqual({
      level: "soft",
      fields: ["resource-data"],
    });
    expect(compareOutcomes(ok, outcome({ ...ok, resources: [] })).fields).toEqual(["resources"]);
    expect(compareOutcomes(ok, outcome({ ...ok, returnValue: { n: "1" } })).fields).toEqual(["return-shape"]);
    const fail = (kind: string, message: string) => outcome({ outcome: "execute", error: { name: kind, message, kind } });
    expect(compareOutcomes(ok, fail("Error", "x")).fields).toContain("outcome");
    expect(compareOutcomes(fail("NotFound", "a"), fail("PermissionDenied", "a")).fields).toEqual(["error-kind"]);
    expect(compareOutcomes(fail("Error", "bad 'a'"), fail("Error", "bad 'b'")).level).toBe("same");
    expect(compareOutcomes(fail("Error", "bad thing"), fail("Error", "other thing")).fields).toEqual(["error-message"]);
    expect(compareOutcomes(fail("network", "fetch failed"), fail("network", "getaddrinfo")).level).toBe("same");
  });

  test("a timeout against a slow failure is timing", () => {
    const slow = outcome({ outcome: "timeout", durationMs: 20_000 });
    expect(compareOutcomes(slow, outcome({ outcome: "execute", error: { name: "E", message: "x", kind: "network" }, durationMs: 15_000 })))
      .toEqual({ level: "soft", fields: ["timing"] });
    expect(compareOutcomes(slow, outcome({ durationMs: 50 })).level).toBe("hard");
  });

  test("engine wording is not a difference", () => {
    const pairs: [string, string][] = [
      ["ctx.readModelData is not a function", "ctx.readModelData is not a function. (In 'ctx.readModelData(\"a\")', 'ctx.readModelData' is undefined)"],
      ["Cannot read properties of undefined (reading 'name')", "undefined is not an object (evaluating 'x.name')"],
      ["foo is not defined", "Can't find variable: foo"],
      [`Unexpected token 'h', "hello" is not valid JSON`, "JSON Parse error: Unexpected identifier \"hello\""],
    ];
    for (const [v8, jsc] of pairs) expect(maskMessage(v8)).toBe(maskMessage(jsc));
    expect(maskMessage("Cannot read properties of null (reading 'a')")).not.toBe(maskMessage("Cannot read properties of undefined (reading 'a')"));
  });

  test("seeded random is the same sequence for the same key", () => {
    const a = seededRandom("@a/b\0m");
    const b = seededRandom("@a/b\0m");
    const seq = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(seq);
    expect(seq.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(seededRandom("@a/b\0n")()).not.toBe(seq[0]);
  });

  test("attribution", () => {
    const a = outcome({});
    const b = outcome({ outcome: "execute", error: { name: "TypeError", message: "x", kind: "TypeError" } });
    expect(judge(undefined, a, a).attribution).toBe("no-reference");
    expect(judge(a, a, a).attribution).toBe("same");
    expect(judge(a, b, b).attribution).toBe("runtime");
    expect(judge(a, a, b).attribution).toBe("bundling");
    expect(judge(a, undefined, b).attribution).toBe("differs");
    expect(judge(a, undefined, a).attribution).toBe("same");
  });
});
