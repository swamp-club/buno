import { useMemo, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { duration, int, repoLabel } from "../data/format.ts";
import { ANY, filterRepos, type RepoSort, sortRepos } from "../data/lists.ts";
import { orderedCounts, REPO_OUTCOMES, tally } from "../data/outcomes.ts";
import { pageOf } from "../data/tests.ts";
import { useResults } from "../state.tsx";
import { ErrorBox, FilterSelect, Link, Loading, OutcomeBadge, OutcomeBar, Pager, SearchBox, SortHead, TagPicker } from "./parts.tsx";

const PAGE_SIZE = 100;

const triple = (t: { passed: number; failed: number; skipped: number }) => `${int(t.passed)} / ${int(t.failed)} / ${int(t.skipped)}`;

export function Repos() {
  const { data, loading, error } = useResults("repos");
  const [outcome, setOutcome] = useState(ANY);
  const [has, setHas] = useState(ANY);
  const [text, setText] = useState("");
  const [sort, setSort] = useState<{ key: RepoSort; desc: boolean }>({ key: "problems", desc: true });
  const [page, setPage] = useState(0);

  const rows = useMemo(
    () => sortRepos(filterRepos(data ?? [], { outcome, has, text }), sort.key, sort.desc),
    [data, outcome, has, text, sort],
  );
  const counts = useMemo(() => tally(data ?? []), [data]);
  const shown = pageOf(rows, page, PAGE_SIZE);
  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(0);
  };
  const all = data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Repositories</h2>
        <TagPicker wf="repos" />
      </div>
      {error && <ErrorBox error={error} />}
      {loading && !data && <Loading what="Reading repository results" />}
      {data && (
        <>
          <OutcomeBar parts={orderedCounts(REPO_OUTCOMES, counts)} label="Repository outcomes" />
          <div className="flex flex-wrap items-center gap-3">
            <SearchBox value={text} onChange={reset(setText)} placeholder="Search repository or extension" />
            <FilterSelect
              label="Outcome"
              value={outcome}
              onChange={reset(setOutcome)}
              options={orderedCounts(REPO_OUTCOMES, counts).map((o) => ({ value: o.outcome, label: o.label, count: o.count }))}
            />
            <FilterSelect
              label="Has"
              value={has}
              onChange={reset(setHas)}
              options={[
                { value: "regressions", label: "Differences", count: all.filter((r) => r.regressions + r.missingInBuno > 0).length },
                { value: "skips", label: "Skipped tests", count: all.filter((r) => r.deno.skipped + r.buno.skipped > 0).length },
                { value: "groupErrors", label: "Run errors", count: all.filter((r) => r.groupErrors.length > 0).length },
              ]}
            />
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead><SortHead k="repo" sort={sort} setSort={setSort}>Repository</SortHead></TableHead>
                <TableHead><SortHead k="outcome" sort={sort} setSort={setSort}>Outcome</SortHead></TableHead>
                <TableHead className="text-right"><SortHead k="denoPassed" sort={sort} setSort={setSort}>Deno pass / fail / skip</SortHead></TableHead>
                <TableHead className="text-right">buno pass / fail / skip</TableHead>
                <TableHead className="text-right"><SortHead k="regressions" sort={sort} setSort={setSort}>Fail only in buno</SortHead></TableHead>
                <TableHead className="text-right"><SortHead k="missingInBuno" sort={sort} setSort={setSort}>Not reported</SortHead></TableHead>
                <TableHead className="text-right"><SortHead k="durationMs" sort={sort} setSort={setSort}>Time</SortHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.rows.map((r) => (
                <TableRow key={r.repo}>
                  <TableCell className="font-mono text-xs">
                    <Link to={{ view: "repo", name: r.dataName }}>{repoLabel(r.repo)}</Link>
                  </TableCell>
                  <TableCell><OutcomeBadge outcome={r.outcome} /></TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{triple(r.deno)}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{triple(r.buno)}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.regressions ? int(r.regressions) : ""}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.missingInBuno ? int(r.missingInBuno) : ""}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{duration(r.durationMs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {rows.length === 0 && <p className="text-sm text-muted-foreground">No repository matches these filters.</p>}
          <Pager page={shown.page} pages={shown.pages} onPage={setPage} total={rows.length} />
        </>
      )}
    </div>
  );
}
