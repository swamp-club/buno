import type { ProjectedData } from "@swamp-club/app-sdk";
import { cel } from "./fetch.ts";

export interface TagInfo {
  tag: string;
  /** When the newest catalog with this tag was written: when its sweep started. */
  listedAt: string;
}

/**
 * The query for a workflow's code tags: each `list` writes a catalog version
 * holding the tag, so a sweep still running already has its tag here.
 */
export function tagsQuery(type: string, tagField: string) {
  return {
    predicate: `modelType == ${cel(type)} && specName == "catalog" && version >= 0`,
    select: `{"tag": attributes.${tagField}, "at": createdAt}`,
  };
}

/** Code tags from the catalog projection, newest first, each once. */
export function parseTags(projected: ProjectedData | undefined): TagInfo[] {
  if (!projected || projected.shape !== "map") return [];
  const newest = new Map<string, string>();
  for (const row of projected.rows) {
    const tag = row.tag;
    const at = row.at;
    if (typeof tag !== "string" || !tag || typeof at !== "string") continue;
    const seen = newest.get(tag);
    if (!seen || at > seen) newest.set(tag, at);
  }
  return [...newest].map(([tag, listedAt]) => ({ tag, listedAt })).sort((a, b) => b.listedAt.localeCompare(a.listedAt));
}

/** The newest item per key, as both behaviors' `summarize` methods choose them. */
export function newestPerKey<T extends { checkedAt: string }>(items: T[], key: (t: T) => string): T[] {
  const newest = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    const seen = newest.get(k);
    if (!seen || item.checkedAt > seen.checkedAt) newest.set(k, item);
  }
  return [...newest.values()];
}
