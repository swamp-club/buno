import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useDataChanges, useRequest, useSwamp } from "@swamp-club/app-sdk/react";
import { type QueryFn, queryAll, resultsPredicate } from "./data/fetch.ts";
import { newestPerKey, parseTags, type TagInfo, tagsQuery } from "./data/tags.ts";
import {
  type ExtensionResult,
  REGISTRY_TYPE,
  REPO_TYPE,
  type RepoResult,
  toExtensionResult,
  toRepoResult,
  type Workflow,
  WORKFLOWS,
} from "./data/types.ts";

export interface Loaded<T> {
  data: T[] | null;
  loading: boolean;
  error: string | null;
}

type ResultOf<W extends Workflow> = W extends "registry" ? ExtensionResult : RepoResult;

/** Refetch at most this often while a sweep writes results. */
const REFRESH_MS = 30_000;

/** Result sets by workflow, tag and refresh round, shared by every view. */
const cache = new Map<string, Promise<unknown[]>>();

async function load(query: QueryFn, wf: Workflow, tag: string): Promise<unknown[]> {
  const { type, tagField } = WORKFLOWS[wf];
  const records = await queryAll(query, resultsPredicate(type, tagField, tag));
  if (wf === "registry") {
    const results = records.map(toExtensionResult).filter((r): r is ExtensionResult => r !== null);
    return newestPerKey(results, (r) => r.extension).sort((a, b) => a.extension.localeCompare(b.extension));
  }
  const results = records.map(toRepoResult).filter((r): r is RepoResult => r !== null);
  return newestPerKey(results, (r) => r.repo).sort((a, b) => a.repo.localeCompare(b.repo));
}

interface Sweeps {
  tags: Record<Workflow, TagInfo[]>;
  tagsLoading: boolean;
  tag: Record<Workflow, string | null>;
  setTag(wf: Workflow, tag: string): void;
  /** Bumped (at most every 30 s) when either behavior writes data. */
  round: number;
}

const SweepsContext = createContext<Sweeps | null>(null);

export function SweepsProvider({ children }: { children: ReactNode }) {
  const reg = useRequest("data.query", tagsQuery(REGISTRY_TYPE, WORKFLOWS.registry.tagField));
  const rep = useRequest("data.query", tagsQuery(REPO_TYPE, WORKFLOWS.repos.tagField));
  const { version } = useDataChanges({ types: [REGISTRY_TYPE, REPO_TYPE] });
  const [round, setRound] = useState(0);
  const last = useRef(0);

  useEffect(() => {
    if (version === 0) return;
    const wait = Math.max(0, last.current + REFRESH_MS - Date.now());
    const t = setTimeout(() => {
      last.current = Date.now();
      setRound((r) => r + 1);
    }, wait);
    return () => clearTimeout(t);
  }, [version]);

  useEffect(() => {
    if (round > 0) {
      reg.refetch();
      rep.refetch();
    }
    // Refetch the tag lists once per round only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round]);

  const tags = useMemo(
    () => ({ registry: parseTags(reg.data?.data.projected), repos: parseTags(rep.data?.data.projected) }),
    [reg.data, rep.data],
  );
  const [chosen, setChosen] = useState<Record<Workflow, string | null>>({ registry: null, repos: null });
  const tag = {
    registry: chosen.registry ?? tags.registry[0]?.tag ?? null,
    repos: chosen.repos ?? tags.repos[0]?.tag ?? null,
  };
  const value: Sweeps = {
    tags,
    tagsLoading: reg.loading || rep.loading,
    tag,
    setTag: (wf, t) => setChosen((c) => ({ ...c, [wf]: t })),
    round,
  };
  return <SweepsContext.Provider value={value}>{children}</SweepsContext.Provider>;
}

export function useSweeps(): Sweeps {
  const s = useContext(SweepsContext);
  if (!s) throw new Error("useSweeps outside SweepsProvider");
  return s;
}

/** The newest result per extension or repository for a tag (the selected one by default). */
export function useResults<W extends Workflow>(wf: W, tagOverride?: string | null): Loaded<ResultOf<W>> {
  const { request } = useSwamp();
  const { tag: selected, round } = useSweeps();
  const tag = tagOverride === undefined ? selected[wf] : tagOverride;
  /** The workflow and tag the state's data belongs to: another tag's data is never shown. */
  const want = tag ? `${wf}\0${tag}` : null;
  const [state, setState] = useState<Loaded<ResultOf<W>> & { for: string | null }>({
    data: null,
    loading: true,
    error: null,
    for: null,
  });

  useEffect(() => {
    if (!tag) {
      setState({ data: null, loading: false, error: null, for: null });
      return;
    }
    let live = true;
    const owner = `${wf}\0${tag}`;
    const key = `${wf}\0${tag}\0${round}`;
    let p = cache.get(key);
    if (!p) {
      // Drop this tag's sets from earlier rounds: only the newest is shown.
      for (const k of cache.keys()) if (k.startsWith(`${wf}\0${tag}\0`) && k !== key) cache.delete(k);
      const query: QueryFn = (payload) => request("data.query", payload);
      p = load(query, wf, tag);
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    setState((s) => ({ ...s, loading: true, error: null }));
    p.then(
      (data) => live && setState({ data: data as ResultOf<W>[], loading: false, error: null, for: owner }),
      (e) => live && setState({ data: null, loading: false, error: e instanceof Error ? e.message : String(e), for: owner }),
    );
    return () => {
      live = false;
    };
  }, [wf, tag, round, request]);

  // A refresh round keeps the tag's data on screen; a tag change shows nothing until its own data arrives.
  if (state.for !== want) return { data: null, loading: true, error: null };
  return { data: state.data, loading: state.loading, error: state.error };
}
