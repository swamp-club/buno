import { useMemo } from "react";
import { useRequest } from "@swamp-club/app-sdk/react";
import { Card, CardContent, CardHeader, CardTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { cel } from "../data/fetch.ts";
import { bytes, duration, repoLabel, when } from "../data/format.ts";
import { type ExtensionResult, REGISTRY_TYPE, toExtensionResult } from "../data/types.ts";
import { useResults, useSweeps } from "../state.tsx";
import { ErrorBox, Fact, Link, Loading, Note, OutcomeBadge, Pre } from "./parts.tsx";

export function ExtensionDetail({ name }: { name: string }) {
  const { tag } = useSweeps();
  const history = useRequest("data.query", {
    predicate: `modelType == ${cel(REGISTRY_TYPE)} && specName == "result" && name == ${cel(name)} && version >= 0`,
    sort: { field: "createdAt", direction: "desc" },
    limit: 50,
  });
  const versions = useMemo(
    () => (history.data?.data.results ?? []).map(toExtensionResult).filter((r): r is ExtensionResult => r !== null),
    [history.data],
  );
  const repos = useResults("repos");

  if (history.error) return <ErrorBox error={history.error} />;
  if (history.loading && versions.length === 0) return <Loading />;
  // The result for the selected tag, else the newest one.
  const r = versions.find((v) => v.tag === tag.registry) ?? versions[0];
  if (!r) return <Note title="Not found">No extension check result is named {name}.</Note>;
  const coveredBy = (repos.data ?? []).filter((x) => x.extensions.includes(r.extension));

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link to={{ view: "extensions" }} className="text-xs">← Extensions</Link>
        <h2 className="mt-1 flex flex-wrap items-center gap-3 font-mono text-base font-semibold">
          {r.extension} <OutcomeBadge outcome={r.outcome} />
        </h2>
      </div>
      {r.tag !== tag.registry && (
        <Note>This extension has no result for code tag {tag.registry}. Showing its newest result, from {r.tag}.</Note>
      )}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Version">{r.extensionVersion}</Fact>
        <Fact label="Code tag">{r.tag}</Fact>
        <Fact label="Checked">{when(r.checkedAt)}</Fact>
        <Fact label="Time">{duration(r.durationMs)}</Fact>
        <Fact label="Failed at">{r.failedStage ?? "–"}</Fact>
        <Fact label="Exit code">{r.exitCode ?? "–"}</Fact>
        <Fact label="Behavior instance">{r.instance}</Fact>
      </dl>
      {r.error && (
        <Card>
          <CardHeader><CardTitle>Error</CardTitle></CardHeader>
          <CardContent><Pre>{r.error}</Pre></CardContent>
        </Card>
      )}
      {r.failures.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Failures ({r.failures.length})</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {r.failures.map((f, i) => (
              <div key={i}>
                <p className="text-sm font-medium">
                  <span className="font-mono">{f.label || "(no label)"}</span> <span className="text-muted-foreground">at {f.stage}</span>
                </p>
                <Pre>{f.error}</Pre>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      {r.loaded.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Loaded entries ({r.loaded.length})</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Methods</TableHead>
                  <TableHead className="text-right">Bundle</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.loaded.map((l, i) => (
                  <TableRow key={i}>
                    <TableCell>{l.kind}</TableCell>
                    <TableCell className="font-mono text-xs">{l.exportedType}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.methods}</TableCell>
                    <TableCell className="text-right tabular-nums">{bytes(l.bundleBytes)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Source repository tests</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {repos.loading && !repos.data && <Loading />}
          {repos.data && coveredBy.length === 0 && (
            <p className="text-muted-foreground">No tested repository publishes this extension (it has no verified source repository, or the repository tests have not run for it).</p>
          )}
          <ul className="flex flex-col gap-1">
            {coveredBy.map((x) => (
              <li key={x.repo} className="flex items-center gap-2">
                <Link to={{ view: "repo", name: x.dataName }}>{repoLabel(x.repo)}</Link>
                <OutcomeBadge outcome={x.outcome} />
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Every recorded check</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Checked</TableHead>
                <TableHead>Code tag</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead className="text-right">Time</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.map((v) => (
                <TableRow key={v.createdAt}>
                  <TableCell className="text-xs">{when(v.checkedAt)}</TableCell>
                  <TableCell className="font-mono text-xs">{v.tag}</TableCell>
                  <TableCell className="text-xs">{v.extensionVersion}</TableCell>
                  <TableCell><OutcomeBadge outcome={v.outcome} /></TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{duration(v.durationMs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
