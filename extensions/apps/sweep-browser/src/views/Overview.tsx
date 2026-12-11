import { useRequest } from "@swamp-club/app-sdk/react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@swamp-club/ui";
import { duration, int, pct, when } from "../data/format.ts";
import { orderedCounts, REGISTRY_OUTCOMES, REPO_OUTCOMES, tally } from "../data/outcomes.ts";
import { type Workflow, WORKFLOWS } from "../data/types.ts";
import { useResults, useSweeps } from "../state.tsx";
import { CopyCommand, ErrorBox, Fact, Link, Loading, OutcomeBar, RunStatus, TagPicker } from "./parts.tsx";

function RecentRuns({ wf }: { wf: Workflow }) {
  const { data, error } = useRequest("workflow.run.search", { workflow: WORKFLOWS[wf].name, limit: 5 });
  if (error) return <p className="text-xs text-muted-foreground">Run history: {error}</p>;
  const runs = data?.data.results ?? [];
  if (runs.length === 0) return <p className="text-xs text-muted-foreground">No runs recorded.</p>;
  return (
    <ul className="flex flex-col gap-1 text-xs">
      {runs.map((r) => (
        <li key={r.runId} className="flex items-center gap-2">
          <RunStatus status={r.status} />
          <Link to={{ view: "runs", runId: r.runId }}>{when(r.startedAt)}</Link>
          <span className="text-muted-foreground">
            {r.status}
            {r.duration !== undefined ? `, ${duration(r.duration)}` : ""}
            {r.stepProgress && r.status === "running" ? `, ${r.stepProgress.completed}/${r.stepProgress.total} steps` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

function RegistryCard() {
  const { tags, tag } = useSweeps();
  const { data, loading, error } = useResults("registry");
  const listed = tags.registry.find((t) => t.tag === tag.registry);
  const counts = tally(data ?? []);
  const total = data?.length ?? 0;
  const ok = counts.ok ?? 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Link to={{ view: "extensions" }}>Extension check</Link>
        </CardTitle>
        <CardDescription>
          Pulls every published extension and loads it on Bun with buno, in a sandbox. Workflow <code>registry-sweep</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <TagPicker wf="registry" />
        {error && <ErrorBox error={error} />}
        {loading && !data && <Loading what="Reading extension results" />}
        {data && (
          <>
            <dl className="grid grid-cols-3 gap-3">
              <Fact label="Extensions">{int(total)}</Fact>
              <Fact label="Loaded">{int(ok)} ({pct(ok, total)})</Fact>
              <Fact label="Sweep started">{when(listed?.listedAt)}</Fact>
            </dl>
            <OutcomeBar parts={orderedCounts(REGISTRY_OUTCOMES, counts)} label="Extension outcomes" />
          </>
        )}
        <div>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">Recent runs</h3>
          <RecentRuns wf="registry" />
        </div>
        <CopyCommand command="swamp workflow run registry-sweep" />
      </CardContent>
    </Card>
  );
}

function ReposCard() {
  const { tags, tag } = useSweeps();
  const { data, loading, error } = useResults("repos");
  const listed = tags.repos.find((t) => t.tag === tag.repos);
  const counts = tally(data ?? []);
  const sum = (f: (r: NonNullable<typeof data>[number]) => number) => (data ?? []).reduce((n, r) => n + f(r), 0);
  const denoPassed = sum((r) => r.deno.passed);
  const regressions = sum((r) => r.regressions);
  const missing = sum((r) => r.missingInBuno);
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Link to={{ view: "repos" }}>Repository tests</Link>
        </CardTitle>
        <CardDescription>
          Runs each extension repository's own tests under Deno and under buno, and compares them test by test. Workflow{" "}
          <code>repo-tests</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <TagPicker wf="repos" />
        {error && <ErrorBox error={error} />}
        {loading && !data && <Loading what="Reading repository results" />}
        {data && (
          <>
            <dl className="grid grid-cols-3 gap-3">
              <Fact label="Repositories">{int(data.length)}</Fact>
              <Fact label="Pass in Deno, also in buno">{pct(denoPassed - regressions - missing, denoPassed)}</Fact>
              <Fact label="Sweep started">{when(listed?.listedAt)}</Fact>
              <Fact label="Fail only in buno">{int(regressions)}</Fact>
              <Fact label="Not reported by buno">{int(missing)}</Fact>
              <Fact label="Skipped (Deno / buno)">
                <Link to={{ view: "skips" }}>
                  {int(sum((r) => r.deno.skipped))} / {int(sum((r) => r.buno.skipped))}
                </Link>
              </Fact>
            </dl>
            <OutcomeBar parts={orderedCounts(REPO_OUTCOMES, counts)} label="Repository outcomes" />
          </>
        )}
        <div>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">Recent runs</h3>
          <RecentRuns wf="repos" />
        </div>
        <CopyCommand command="swamp workflow run repo-tests" />
      </CardContent>
    </Card>
  );
}

export function Overview() {
  const { tagsLoading, tags } = useSweeps();
  if (tagsLoading && tags.registry.length + tags.repos.length === 0) return <Loading />;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <RegistryCard />
      <ReposCard />
    </div>
  );
}
