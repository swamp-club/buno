import type { DataQueryPayload, DataQueryReply, DataRecord } from "@swamp-club/app-sdk";

export type QueryFn = (payload: DataQueryPayload) => Promise<DataQueryReply>;

/** Page size for result sets: a page of registry results is about 0.5 MB. */
export const PAGE = 1000;
/** A ceiling so a runaway predicate cannot loop for ever. */
const MAX_PAGES = 50;

/** Every record a predicate matches, newest first, following `nextCursor`. */
export async function queryAll(query: QueryFn, predicate: string): Promise<DataRecord[]> {
  const out: DataRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const reply = await query({
      predicate,
      limit: PAGE,
      sort: { field: "createdAt", direction: "desc" },
      ...(cursor ? { cursor } : {}),
    });
    out.push(...reply.data.results);
    cursor = reply.data.nextCursor;
    if (!cursor) break;
  }
  return out;
}

/** Quotes a value for a CEL string literal. */
export function cel(value: string): string {
  return JSON.stringify(value);
}

/** Results of one workflow for one code tag, every version, so older items are found too. */
export function resultsPredicate(type: string, tagField: string, tag: string): string {
  return `modelType == ${cel(type)} && specName == "result" && attributes.${tagField} == ${cel(tag)} && version >= 0`;
}
