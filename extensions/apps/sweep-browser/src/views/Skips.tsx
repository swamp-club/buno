import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { int, repoLabel } from "../data/format.ts";
import { skipReport } from "../data/skips.ts";
import { useResults } from "../state.tsx";
import { ErrorBox, Fact, Link, Loading, Note, SearchBox, TagPicker } from "./parts.tsx";

export function Skips() {
  const { data, loading, error } = useResults("repos");
  const report = useMemo(() => skipReport(data ?? []), [data]);
  const [text, setText] = useState("");
  const q = text.trim().toLowerCase();
  // A repository that matches keeps every skipped test; otherwise only the tests that match are kept.
  const repos = report.repos
    .map((r) =>
      !q || r.repo.toLowerCase().includes(q)
        ? r
        : { ...r, tests: r.tests.filter((t) => t.file.toLowerCase().includes(q) || t.name.toLowerCase().includes(q)) }
    )
    .filter((r) => !q || r.repo.toLowerCase().includes(q) || r.tests.length > 0);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Skipped tests</h2>
        <TagPicker wf="repos" />
      </div>
      <p className="text-sm text-muted-foreground">
        A test is skipped when its own code says so (for example <code>ignore: !Deno.env.get("X")</code>). The report gives no reason,
        so read the test to find out why.
      </p>
      {error && <ErrorBox error={error} />}
      {loading && !data && <Loading what="Reading repository results" />}
      {data && (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Fact label="Skipped under Deno">{int(report.denoSkipped)}</Fact>
            <Fact label="Skipped under buno">{int(report.bunoSkipped)}</Fact>
            <Fact label="Repositories with skips">{int(report.repos.length)}</Fact>
            <Fact label="Without test names">{int(report.unrecorded)}</Fact>
          </dl>
          {report.unrecorded > 0 && (
            <Note>
              {report.unrecorded} of these runs recorded only how many tests were skipped, not which. Runs from commit 22a97cf on
              record each one.
            </Note>
          )}
          <SearchBox value={text} onChange={setText} placeholder="Search repository, file or test" />
          {repos.map((r) => (
            <Card key={r.repo}>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-3 text-sm">
                  <Link to={{ view: "repo", name: r.dataName }} className="font-mono">{repoLabel(r.repo)}</Link>
                  <span className="font-normal text-muted-foreground">
                    Deno {int(r.denoSkipped)}, buno {int(r.bunoSkipped)}
                    {r.recorded ? ` · both ${r.both}, Deno only ${r.denoOnly}, buno only ${r.bunoOnly}` : ""}
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {!r.recorded && <p className="text-xs text-muted-foreground">Test names not recorded by this run.</p>}
                {r.tests.length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>File</TableHead>
                        <TableHead>Test</TableHead>
                        <TableHead>Deno</TableHead>
                        <TableHead>buno</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {r.tests.map((t, i) => (
                        <TableRow key={i}>
                          <TableCell className="max-w-xs break-all font-mono text-xs">{t.dir === "." ? t.file : `${t.dir}/${t.file}`}</TableCell>
                          <TableCell className="text-xs">{t.name}</TableCell>
                          <TableCell className="text-xs">{t.deno}</TableCell>
                          <TableCell className="text-xs">{t.buno}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>
          ))}
          {repos.length === 0 && <p className="text-sm text-muted-foreground">No skipped test matches.</p>}
        </>
      )}
    </div>
  );
}
