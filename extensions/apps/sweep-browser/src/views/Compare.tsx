import { useMemo } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  NativeSelect,
  NativeSelectOption,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@swamp-club/ui";
import { diffRepos, diffResults, type OutcomeChange } from "../data/compare.ts";
import { int, repoLabel, when } from "../data/format.ts";
import { href, type Route } from "../data/routes.ts";
import type { ExtensionResult, RepoResult, Workflow } from "../data/types.ts";
import { WORKFLOWS } from "../data/types.ts";
import { type Loaded, useResults, useSweeps } from "../state.tsx";
import { ErrorBox, Fact, Link, Loading, Note, OutcomeBadge } from "./parts.tsx";

const signed = (n: number) => (n > 0 ? `+${int(n)}` : int(n));

function ChangeTable<T extends ExtensionResult | RepoResult>(
  { title, rows, to, label }: {
    title: string;
    rows: OutcomeChange<T>[];
    to: (t: T) => Route;
    label: (t: T) => string;
  },
) {
  return (
    <Card>
      <CardHeader><CardTitle>{title} ({int(rows.length)})</CardTitle></CardHeader>
      <CardContent>
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Before</TableHead>
                <TableHead>After</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((c) => {
                const t = (c.after ?? c.before)!;
                return (
                  <TableRow key={c.key}>
                    <TableCell className="font-mono text-xs">
                      <Link to={to(t)}>{label(t)}</Link>
                    </TableCell>
                    <TableCell>{c.before ? <OutcomeBadge outcome={c.before.outcome} /> : <span className="text-xs text-muted-foreground">not in this sweep</span>}</TableCell>
                    <TableCell>{c.after ? <OutcomeBadge outcome={c.after.outcome} /> : <span className="text-xs text-muted-foreground">not in this sweep</span>}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function TestChanges({ title, rows }: { title: string; rows: ReturnType<typeof diffRepos>["fixed"] }) {
  return (
    <Card>
      <CardHeader><CardTitle>{title} ({int(rows.length)})</CardTitle></CardHeader>
      <CardContent>
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Repository</TableHead>
                <TableHead>File</TableHead>
                <TableHead>Test</TableHead>
                <TableHead>Kind</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 500).map((d, i) => (
                <TableRow key={i}>
                  <TableCell className="font-mono text-xs">{repoLabel(d.repo)}</TableCell>
                  <TableCell className="max-w-xs break-all font-mono text-xs">{d.dir === "." ? d.file : `${d.dir}/${d.file}`}</TableCell>
                  <TableCell className="text-xs">{d.name}</TableCell>
                  <TableCell className="text-xs">{d.kind === "failed" ? "fails in buno" : "not reported"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {rows.length > 500 && <p className="mt-2 text-xs text-muted-foreground">The first 500 are listed.</p>}
      </CardContent>
    </Card>
  );
}

function pending<T>(a: Loaded<T>, b: Loaded<T>) {
  return (a.loading && !a.data) || (b.loading && !b.data);
}

function RegistryCompare({ a, b }: { a: string; b: string }) {
  const before = useResults("registry", a);
  const after = useResults("registry", b);
  const diff = useMemo(
    () => (before.data && after.data ? diffResults(before.data, after.data, (r) => r.extension) : null),
    [before.data, after.data],
  );
  if (before.error || after.error) return <ErrorBox error={(before.error ?? after.error)!} />;
  if (pending(before, after) || !diff) return <Loading what="Reading both sweeps" />;
  const label = (r: ExtensionResult) => r.extension;
  const to = (r: ExtensionResult): Route => ({ view: "extension", name: r.dataName });
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Outcome changed">{int(diff.changed.length)}</Fact>
        <Fact label="Only in the newer sweep">{int(diff.added.length)}</Fact>
        <Fact label="Only in the older sweep">{int(diff.removed.length)}</Fact>
        <Fact label="Same outcome">{int(diff.unchanged)}</Fact>
      </dl>
      <ChangeTable title="Outcome changed" rows={diff.changed} label={label} to={to} />
      <ChangeTable title="Only in the newer sweep" rows={diff.added} label={label} to={to} />
      <ChangeTable title="Only in the older sweep" rows={diff.removed} label={label} to={to} />
    </>
  );
}

function ReposCompare({ a, b }: { a: string; b: string }) {
  const before = useResults("repos", a);
  const after = useResults("repos", b);
  const diff = useMemo(() => (before.data && after.data ? diffRepos(before.data, after.data) : null), [before.data, after.data]);
  if (before.error || after.error) return <ErrorBox error={(before.error ?? after.error)!} />;
  if (pending(before, after) || !diff) return <Loading what="Reading both sweeps" />;
  const label = (r: RepoResult) => repoLabel(r.repo);
  const to = (r: RepoResult): Route => ({ view: "repo", name: r.dataName });
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Outcome changed">{int(diff.changed.length)}</Fact>
        <Fact label="Fail only in buno, change">{signed(diff.regressionsDelta)}</Fact>
        <Fact label="Not reported by buno, change">{signed(diff.missingDelta)}</Fact>
        <Fact label="Same outcome">{int(diff.unchanged)}</Fact>
      </dl>
      {diff.partial.length > 0 && (
        <Note>
          In {diff.partial.length} repositories one of the runs kept only its first 50 details (runs before commit 22a97cf). There, a
          test listed as new may have failed before without being recorded, and a test listed as fixed may still fail without being
          recorded. The totals above are exact.
        </Note>
      )}
      {diff.unreported.length > 0 && (
        <Note>
          In {diff.unreported.length} repositories one of the runs produced no test report (a crash, timeout, error or failed clone), so
          their tests are not compared below, and the changes above leave them out.
        </Note>
      )}
      <ChangeTable title="Outcome changed" rows={diff.changed} label={label} to={to} />
      <TestChanges title="New differences" rows={diff.newProblems} />
      <TestChanges title="Fixed differences" rows={diff.fixed} />
      <ChangeTable title="Only in the newer sweep" rows={diff.added} label={label} to={to} />
      <ChangeTable title="Only in the older sweep" rows={diff.removed} label={label} to={to} />
    </>
  );
}

export function Compare({ workflow, a, b }: { workflow: Workflow; a?: string; b?: string }) {
  const { tags } = useSweeps();
  const { navigate } = useSwamp();
  const list = tags[workflow];
  const newer = b ?? list[0]?.tag;
  const older = a ?? list.find((t) => t.tag !== newer)?.tag;
  const go = (wf: Workflow, x?: string, y?: string) => navigate(href({ view: "compare", workflow: wf, a: x, b: y }));

  const picker = (label: string, value: string | undefined, set: (v: string) => void) => (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      {label}
      <NativeSelect size="sm" value={value ?? ""} onChange={(e) => set(e.target.value)} aria-label={label}>
        {list.map((t) => (
          <NativeSelectOption key={t.tag} value={t.tag}>{t.tag} ({when(t.listedAt)})</NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">Compare two sweeps</h2>
      <Tabs value={workflow} onValueChange={(v) => go(v as Workflow)}>
        <TabsList>
          <TabsTrigger value="repos">{WORKFLOWS.repos.label}</TabsTrigger>
          <TabsTrigger value="registry">{WORKFLOWS.registry.label}</TabsTrigger>
        </TabsList>
      </Tabs>
      {list.length < 2 ? (
        <Note>This workflow has results for only {list.length} code tag. Run it again after a code change to compare.</Note>
      ) : (
        <>
          <div className="flex flex-wrap gap-4">
            {picker("Older", older, (v) => go(workflow, v, newer))}
            {picker("Newer", newer, (v) => go(workflow, older, v))}
          </div>
          {older && newer && older === newer && <Note>Pick two different code tags.</Note>}
          {older && newer && older !== newer && (
            workflow === "registry" ? <RegistryCompare a={older} b={newer} /> : <ReposCompare a={older} b={newer} />
          )}
        </>
      )}
    </div>
  );
}
