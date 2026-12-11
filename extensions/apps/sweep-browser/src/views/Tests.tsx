import { useMemo, useState } from "react";
import { useRequest } from "@swamp-club/app-sdk/react";
import { Badge, Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { cel } from "../data/fetch.ts";
import { int, repoLabel } from "../data/format.ts";
import {
  contentText,
  filterTests,
  pageOf,
  parseTests,
  pickFileVersion,
  type Preset,
  PRESETS,
  presetCounts,
} from "../data/tests.ts";
import { type Outcome, REPO_TYPE, type RepoResult, toRepoResult } from "../data/types.ts";
import { useSweeps } from "../state.tsx";
import { ErrorBox, Link, Loading, Note, Pager, SearchBox } from "./parts.tsx";

const PAGE_SIZE = 200;

const OUTCOME_COLORS: Record<Outcome, string> = {
  passed: "var(--swamp-success)",
  failed: "var(--swamp-danger)",
  skipped: "var(--swamp-warning)",
};

function Cell({ outcome, repeat }: { outcome: Outcome | null; repeat?: boolean }) {
  if (!outcome) {
    return (
      <span className="text-xs text-muted-foreground">
        {repeat ? "reported fewer times (extra copy)" : "not reported"}
      </span>
    );
  }
  return (
    <Badge variant="outline" className="gap-1.5">
      <i className="inline-block h-2 w-2 rounded-full" style={{ background: OUTCOME_COLORS[outcome] }} aria-hidden />
      {outcome}
    </Badge>
  );
}

function useRepoResult(name: string): { result: RepoResult | null; loading: boolean; error: string | null } {
  const { tag } = useSweeps();
  const q = useRequest("data.query", {
    predicate: `modelType == ${cel(REPO_TYPE)} && specName == "result" && name == ${cel(name)} && version >= 0`,
    sort: { field: "createdAt", direction: "desc" },
    limit: 50,
  });
  const versions = useMemo(
    () => (q.data?.data.results ?? []).map(toRepoResult).filter((r): r is RepoResult => r !== null),
    [q.data],
  );
  const withTests = versions.filter((v) => v.testsData);
  const result = withTests.find((v) => v.tag === tag.repos) ?? withTests[0] ?? versions[0] ?? null;
  return { result, loading: q.loading, error: q.error };
}

export function Tests({ name }: { name: string }) {
  const { result, loading, error } = useRepoResult(name);
  const fileVersions = useRequest(
    "data.query",
    {
      predicate: `modelName == ${cel(result?.instance ?? "")} && name == ${cel(result?.testsData ?? "")} && version >= 0`,
      select: `{"version": version, "at": createdAt}`,
    },
    { enabled: Boolean(result?.testsData) },
  );
  const version = useMemo(() => {
    const p = fileVersions.data?.data.projected;
    if (!p || p.shape !== "map" || !result) return null;
    const rows = p.rows.flatMap((r) =>
      typeof r.version === "number" && typeof r.at === "string" ? [{ version: r.version, at: r.at }] : []
    );
    return pickFileVersion(rows, result.createdAt);
  }, [fileVersions.data, result]);
  const file = useRequest(
    "data.get",
    { modelIdOrName: result?.instance ?? "", dataName: result?.testsData ?? "", version: version ?? undefined, includeContent: true },
    { enabled: version !== null },
  );
  const parsed = useMemo(
    () => (file.data ? parseTests(contentText(file.data.data.content, file.data.data.contentEncoding)) : null),
    [file.data],
  );

  const [preset, setPreset] = useState<Preset>("all");
  const [text, setText] = useState("");
  const [page, setPage] = useState(0);
  const counts = useMemo(() => (parsed ? presetCounts(parsed.rows) : null), [parsed]);
  const rows = useMemo(() => (parsed ? filterTests(parsed.rows, { ...PRESETS[preset], text }) : []), [parsed, preset, text]);
  const shown = pageOf(rows, page, PAGE_SIZE);

  if (error) return <ErrorBox error={error} />;
  if (loading && !result) return <Loading />;
  if (!result) return <Note title="Not found">No repository test result is named {name}.</Note>;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link to={{ view: "repo", name }} className="text-xs">← {repoLabel(result.repo)}</Link>
        <h2 className="mt-1 text-base font-semibold">Every test</h2>
        <p className="text-xs text-muted-foreground">
          Code tag {result.tag}, commit {result.commit?.slice(0, 12) ?? "–"}. Each row is one test as Deno and buno reported it.
        </p>
      </div>
      {!result.testsData && (
        <Note>This run did not record each test. Runs from commit 22a97cf on write a tests file; run repo-tests again to get one.</Note>
      )}
      {(fileVersions.error || file.error) && <ErrorBox error={fileVersions.error ?? file.error ?? ""} />}
      {result.testsData && !parsed && !file.error && !fileVersions.error && !(fileVersions.data && version === null) && (
        <Loading what="Reading the tests file" />
      )}
      {result.testsData && fileVersions.data && version === null && (
        <Note>The tests file for this run is gone (only the newest five versions are kept).</Note>
      )}
      {parsed && counts && (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Test views">
            {(Object.keys(PRESETS) as Preset[]).map((k) => (
              <Button
                key={k}
                size="sm"
                variant={preset === k ? "default" : "outline"}
                onClick={() => {
                  setPreset(k);
                  setPage(0);
                }}
              >
                {PRESETS[k].label} ({int(counts[k])})
              </Button>
            ))}
          </div>
          <SearchBox
            value={text}
            onChange={(v) => {
              setText(v);
              setPage(0);
            }}
            placeholder="Search file or test name"
          />
          {parsed.bad > 0 && <Note>{parsed.bad} line(s) of the file are not test rows and are left out.</Note>}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>Test</TableHead>
                <TableHead>Deno</TableHead>
                <TableHead>buno</TableHead>
                <TableHead>Message</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.rows.map((t, i) => (
                <TableRow key={`${t.dir}/${t.file}/${t.name}/${i}`}>
                  <TableCell className="max-w-xs break-all font-mono text-xs">{t.dir === "." ? t.file : `${t.dir}/${t.file}`}</TableCell>
                  <TableCell className="max-w-sm text-xs">{t.name}</TableCell>
                  <TableCell><Cell outcome={t.deno} repeat={t.repeat} /></TableCell>
                  <TableCell><Cell outcome={t.buno} repeat={t.repeat} /></TableCell>
                  <TableCell className="max-w-md">
                    {(t.bunoMessage || t.denoMessage) && (
                      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
                        {t.bunoMessage ? `buno: ${t.bunoMessage}` : ""}
                        {t.bunoMessage && t.denoMessage ? "\n" : ""}
                        {t.denoMessage ? `deno: ${t.denoMessage}` : ""}
                      </pre>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {rows.length === 0 && <p className="text-sm text-muted-foreground">No test matches.</p>}
          <Pager page={shown.page} pages={shown.pages} onPage={setPage} total={rows.length} />
        </>
      )}
    </div>
  );
}
