import { expect, test } from "bun:test";
import type { DataQueryPayload, DataQueryReply, DataRecord } from "@swamp-club/app-sdk";
import { connectApp, createMockHost } from "@swamp-club/app-sdk";
import { queryAll, resultsPredicate } from "./fetch.ts";

const rec = (name: string) => ({ name, content: {} }) as unknown as DataRecord;

test("queryAll follows nextCursor until the last page", async () => {
  const pages: Record<string, DataQueryReply> = {
    "": { data: { predicate: "p", results: [rec("a"), rec("b")], total: 2, limited: true, nextCursor: "c1" } },
    c1: { data: { predicate: "p", results: [rec("c")], total: 1, limited: false } },
  };
  const seen: DataQueryPayload[] = [];
  const out = await queryAll(async (p) => {
    seen.push(p);
    return pages[p.cursor ?? ""]!;
  }, "p");
  expect(out.map((r) => r.name)).toEqual(["a", "b", "c"]);
  expect(seen[0]!.sort).toEqual({ field: "createdAt", direction: "desc" });
  expect(seen[1]!.cursor).toBe("c1");
});

test("result predicates quote the tag and include every version", () => {
  expect(resultsPredicate("@buno/repo-tests", "codeTag", 'x"y')).toBe(
    'modelType == "@buno/repo-tests" && specName == "result" && attributes.codeTag == "x\\"y" && version >= 0',
  );
});

test("the app's grant allows its reads and refuses runs", async () => {
  const host = createMockHost({
    app: { capabilities: ["data:read", "runs:read"] },
    responses: { "data.query": { data: { predicate: "p", results: [], total: 0, limited: false } } },
  });
  const { client } = await connectApp({}, host.port);
  const reply = await client.request<DataQueryReply>("data.query", { predicate: "p" });
  expect(reply.data.total).toBe(0);
  await expect(client.request("workflow.run", { workflowIdOrName: "repo-tests" })).rejects.toThrow();
});
