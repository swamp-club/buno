import { useMemo, useState } from "react";
import { useRequest } from "@swamp-club/app-sdk/react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@swamp-club/ui";
import { cel } from "../data/fetch.ts";
import { duration, int, repoLabel, when } from "../data/format.ts";
import { slugOf } from "../data/routes.ts";
import { pageOf } from "../data/tests.ts";
import { type Detail, REPO_TYPE, type RepoResult, toRepoResult } from "../data/types.ts";
import { useSweeps } from "../state.tsx";
import { ErrorBox, Fact, Link, Loading, Note, OutcomeBadge, Pager, Pre } from "./parts.tsx";

const PAGE_SIZE = 100;

function DetailTable({ rows, showMessage }: { rows: Detail[]; showMessage: boolean }) {
  const [page, setPage] = useState(0);
  const shown = pageOf(rows, page, PAGE_SIZE);
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">None.</p>;
  return (
    <div className="flex flex-col gap-2">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>File</TableHead>
            <TableHead>Test</TableHead>
            {showMessage && <TableHead>Message</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.rows.map((d, i) => (
            <TableRow key={`${d.dir}/${d.file}/${d.name}/${i}`}>
              <TableCell className="max-w-xs break-all font-mono text-xs">{d.dir === "." ? d.file : `${d.dir}/${d.file}`}</TableCell>
              <TableCell className="max-w-sm text-xs">{d.name}</TableCell>
              {showMessage && (
                <TableCell className="max-w-md">
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">{d.message}</pre>
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Pager page={shown.page} pages={shown.pages} onPage={setPage} total={rows.length} />
    </div>
  );
}

export function RepoDetail({ name }: { name: string }) {
  const { tag } = useSweeps();
  const history = useRequest("data.query", {
    predicate: `modelType == ${cel(REPO_TYPE)} && specName == "result" && name == ${cel(name)} && version >= 0`,
    sort: { field: "createdAt", direction: "desc" },
    limit: 50,
  });
  const versions = useMemo(
    () => (history.data?.data.results ?? []).map(toRepoResult).filter((r): r is RepoResult => r !== null),
    [history.data],
  );

  if (history.error) return <ErrorBox error={history.error} />;
  if (history.loading && versions.length === 0) return <Loading />;
  const r = versions.find((v) => v.tag === tag.repos) ?? versions[0];
  if (!r) return <Note title="Not found">No repository test result is named {name}.</Note>;

  const failed = r.details.filter((d) => d.kind === "failed");
  const missing = r.details.filter((d) => d.kind === "missing");
  const skipped = r.details.filter((d) => d.kind === "skipped");
  const capped = !r.detailsComplete && failed.length + missing.length < r.regressions + r.missingInBuno;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link to={{ view: "repos" }} className="text-xs">← Repositories</Link>
        <h2 className="mt-1 flex flex-wrap items-center gap-3 text-base font-semibold">
          <a href={r.repo} target="_blank" rel="noreferrer" className="font-mono hover:underline">{repoLabel(r.repo)}</a>
          <OutcomeBadge outcome={r.outcome} />
        </h2>
      </div>
      {r.tag !== tag.repos && <Note>This repository has no result for code tag {tag.repos}. Showing its newest result, from {r.tag}.</Note>}
      {r.error && <ErrorBox error={r.error} />}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Commit">{r.commit ? r.commit.slice(0, 12) : "–"}</Fact>
        <Fact label="Commit date">{when(r.commitDate)}</Fact>
        <Fact label="Checked">{when(r.checkedAt)}</Fact>
        <Fact label="Time">{duration(r.durationMs)}</Fact>
        <Fact label="Test files">{int(r.testFiles)} in {int(r.groups)} project(s)</Fact>
        <Fact label="Deno pass / fail / skip">{int(r.deno.passed)} / {int(r.deno.failed)} / {int(r.deno.skipped)}</Fact>
        <Fact label="buno pass / fail / skip">{int(r.buno.passed)} / {int(r.buno.failed)} / {int(r.buno.skipped)}</Fact>
        <Fact label="Fail in Deno, pass in buno">{int(r.bunoOnlyPasses)}</Fact>
        <Fact label="Sandbox">{r.sandbox ?? "not recorded"}</Fact>
        <Fact label="Deno">{r.denoVersion ?? "not recorded"}</Fact>
        <Fact label="Bun">{r.bunVersion ?? "not recorded"}</Fact>
        <Fact label="Code tag">{r.tag}</Fact>
      </dl>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {r.testsData
          ? <Link to={{ view: "tests", name }}>Browse every test ({int(r.deno.passed + r.deno.failed + r.deno.skipped)} under Deno) →</Link>
          : <span className="text-muted-foreground">This run did not record each test (runs before commit 22a97cf).</span>}
      </div>
      <Card>
        <CardHeader><CardTitle>Differences</CardTitle></CardHeader>
        <CardContent>
          {capped && (
            <Note>
              This run kept only its first 50 details: {int(failed.length + missing.length)} of {int(r.regressions + r.missingInBuno)} are listed, and skipped tests are not.
            </Note>
          )}
          <Tabs defaultValue={failed.length ? "failed" : missing.length ? "missing" : "skipped"} className="mt-2">
            <TabsList>
              <TabsTrigger value="failed">Fail only in buno ({int(r.regressions)})</TabsTrigger>
              <TabsTrigger value="missing">Not reported by buno ({int(r.missingInBuno)})</TabsTrigger>
              <TabsTrigger value="skipped">Skipped ({r.detailsComplete ? int(skipped.length) : "not recorded"})</TabsTrigger>
            </TabsList>
            <TabsContent value="failed"><DetailTable rows={failed} showMessage /></TabsContent>
            <TabsContent value="missing"><DetailTable rows={missing} showMessage /></TabsContent>
            <TabsContent value="skipped">
              {r.detailsComplete ? <DetailTable rows={skipped} showMessage /> : (
                <p className="text-sm text-muted-foreground">
                  This run recorded only the skip counts (Deno {r.deno.skipped}, buno {r.buno.skipped}), not which tests.
                </p>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
      {r.groupErrors.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Run errors ({r.groupErrors.length})</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {r.groupErrors.map((g, i) => (
              <div key={i}>
                <p className="text-sm font-medium">
                  <span className="font-mono">{g.dir}</span> <span className="text-muted-foreground">({g.phase})</span>
                </p>
                <Pre>{g.error}</Pre>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Extensions this repository publishes ({r.extensions.length})</CardTitle></CardHeader>
        <CardContent>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs">
            {r.extensions.map((e) => (
              <li key={e}><Link to={{ view: "extension", name: slugOf(e) }}>{e}</Link></li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Every recorded run</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Checked</TableHead>
                <TableHead>Code tag</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead className="text-right">Fail only in buno</TableHead>
                <TableHead className="text-right">Not reported</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.map((v) => (
                <TableRow key={v.createdAt}>
                  <TableCell className="text-xs">{when(v.checkedAt)}</TableCell>
                  <TableCell className="font-mono text-xs">{v.tag || "(none)"}</TableCell>
                  <TableCell className="font-mono text-xs">{v.commit?.slice(0, 12) ?? "–"}</TableCell>
                  <TableCell><OutcomeBadge outcome={v.outcome} /></TableCell>
                  <TableCell className="text-right tabular-nums">{int(v.regressions)}</TableCell>
                  <TableCell className="text-right tabular-nums">{int(v.missingInBuno)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
