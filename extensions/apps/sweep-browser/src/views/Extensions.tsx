import { useMemo, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { countBy, duration, int } from "../data/format.ts";
import { ANY, type ExtensionSort, filterExtensions, sortExtensions } from "../data/lists.ts";
import { orderedCounts, outcomeStyle, REGISTRY_OUTCOMES, tally } from "../data/outcomes.ts";
import { pageOf } from "../data/tests.ts";
import { useResults } from "../state.tsx";
import { ErrorBox, FilterSelect, Link, Loading, OutcomeBadge, OutcomeBar, Pager, SearchBox, SortHead, TagPicker } from "./parts.tsx";

const PAGE_SIZE = 100;

export function Extensions() {
  const { data, loading, error } = useResults("registry");
  const [outcome, setOutcome] = useState(ANY);
  const [stage, setStage] = useState(ANY);
  const [text, setText] = useState("");
  const [sort, setSort] = useState<{ key: ExtensionSort; desc: boolean }>({ key: "extension", desc: false });
  const [page, setPage] = useState(0);

  const rows = useMemo(
    () => sortExtensions(filterExtensions(data ?? [], { outcome, stage, text }), sort.key, sort.desc),
    [data, outcome, stage, text, sort],
  );
  const counts = useMemo(() => tally(data ?? []), [data]);
  const stages = useMemo(() => countBy((data ?? []).filter((r) => r.failedStage), (r) => r.failedStage!), [data]);
  const shown = pageOf(rows, page, PAGE_SIZE);
  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(0);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Extensions</h2>
        <TagPicker wf="registry" />
      </div>
      {error && <ErrorBox error={error} />}
      {loading && !data && <Loading what="Reading extension results" />}
      {data && (
        <>
          <OutcomeBar parts={orderedCounts(REGISTRY_OUTCOMES, counts)} label="Extension outcomes" />
          <div className="flex flex-wrap items-center gap-3">
            <SearchBox value={text} onChange={reset(setText)} placeholder="Search name or error" />
            <FilterSelect
              label="Outcome"
              value={outcome}
              onChange={reset(setOutcome)}
              options={orderedCounts(REGISTRY_OUTCOMES, counts).map((o) => ({ value: o.outcome, label: o.label, count: o.count }))}
            />
            <FilterSelect
              label="Failed at"
              value={stage}
              onChange={reset(setStage)}
              options={stages.map(([s, n]) => ({ value: s, label: s, count: n }))}
            />
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead><SortHead k="extension" sort={sort} setSort={setSort}>Extension</SortHead></TableHead>
                <TableHead>Version</TableHead>
                <TableHead><SortHead k="outcome" sort={sort} setSort={setSort}>Outcome</SortHead></TableHead>
                <TableHead><SortHead k="loaded" sort={sort} setSort={setSort}>Entries</SortHead></TableHead>
                <TableHead>Error</TableHead>
                <TableHead className="text-right"><SortHead k="durationMs" sort={sort} setSort={setSort}>Time</SortHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.rows.map((r) => (
                <TableRow key={r.extension}>
                  <TableCell className="font-mono text-xs">
                    <Link to={{ view: "extension", name: r.dataName }}>{r.extension}</Link>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{r.extensionVersion}</TableCell>
                  <TableCell><OutcomeBadge outcome={r.outcome} /></TableCell>
                  <TableCell className="tabular-nums">{int(r.loaded.length)}</TableCell>
                  <TableCell className="max-w-md truncate text-xs text-muted-foreground" title={r.error ?? ""}>
                    {r.failedStage ? `${r.failedStage}: ` : ""}
                    {r.error?.split("\n")[0] ?? ""}
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-xs">{duration(r.durationMs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {rows.length === 0 && <p className="text-sm text-muted-foreground">No extension matches these filters.</p>}
          <Pager page={shown.page} pages={shown.pages} onPage={setPage} total={rows.length} />
          <p className="text-xs text-muted-foreground">
            {outcomeStyle("ok").label}: the extension bundled, imported and matched the Swamp contract under buno. No method ran.
          </p>
        </>
      )}
    </div>
  );
}
