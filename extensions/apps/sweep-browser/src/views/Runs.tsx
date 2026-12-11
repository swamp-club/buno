import { useRequest } from "@swamp-club/app-sdk/react";
import { Card, CardContent, CardHeader, CardTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@swamp-club/ui";
import { duration, int, when } from "../data/format.ts";
import { WORKFLOWS } from "../data/types.ts";
import { ErrorBox, Fact, Link, Loading, Pre, RunStatus } from "./parts.tsx";

const NAMES = [WORKFLOWS.registry.name, WORKFLOWS.repos.name];

function RunDetail({ runId }: { runId: string }) {
  const run = useRequest("workflow.history.get", { workflowIdOrName: runId, exactRun: true });
  const logs = useRequest("workflow.history.logs", { runIdOrWorkflow: runId, tail: 200 });
  if (run.error) return <ErrorBox error={run.error} />;
  if (run.loading && !run.data) return <Loading />;
  const r = run.data?.data;
  if (!r) return null;
  const steps = r.jobs.flatMap((j) => j.steps.map((s) => ({ job: j.name, ...s })));
  const failed = steps.filter((s) => s.status === "failed");
  const counts = steps.reduce<Record<string, number>>((m, s) => ({ ...m, [s.status]: (m[s.status] ?? 0) + 1 }), {});
  const log = logs.data?.data;
  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link to={{ view: "runs" }} className="text-xs">← Runs</Link>
        <h2 className="mt-1 flex flex-wrap items-center gap-3 text-base font-semibold">
          {r.workflowName} <RunStatus status={r.status} />
        </h2>
        <p className="font-mono text-xs text-muted-foreground">{r.id}</p>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label="Started">{when(r.startedAt)}</Fact>
        <Fact label="Finished">{when(r.completedAt)}</Fact>
        <Fact label="Duration">{duration(r.duration)}</Fact>
        <Fact label="Steps">{Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ") || "–"}</Fact>
      </dl>
      {r.inputs && Object.keys(r.inputs).length > 0 && (
        <Card>
          <CardHeader><CardTitle>Inputs</CardTitle></CardHeader>
          <CardContent><Pre>{JSON.stringify(r.inputs, null, 2)}</Pre></CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Jobs</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Job</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Steps</TableHead>
                <TableHead className="text-right">Duration</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {r.jobs.map((j) => (
                <TableRow key={j.name}>
                  <TableCell>{j.name}</TableCell>
                  <TableCell><RunStatus status={j.status} /></TableCell>
                  <TableCell className="text-right tabular-nums">{int(j.steps.length)}</TableCell>
                  <TableCell className="text-right tabular-nums text-xs">{duration(j.duration)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      {failed.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Failed steps ({failed.length})</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {failed.slice(0, 100).map((s) => (
              <div key={`${s.job}/${s.name}`}>
                <p className="font-mono text-xs">{s.job}/{s.name}</p>
                {s.error && <Pre>{s.error}</Pre>}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Log (last 200 lines)</CardTitle></CardHeader>
        <CardContent>
          {logs.error && <p className="text-xs text-muted-foreground">{logs.error}</p>}
          {log?.type === "log" && <Pre>{log.log.lines.join("\n")}</Pre>}
          {log && log.type !== "log" && <p className="text-xs text-muted-foreground">No log was kept for this run.</p>}
        </CardContent>
      </Card>
    </div>
  );
}

function RunList() {
  const summary = useRequest("workflow.run.summary", { since: "90d", workflows: NAMES, recentLimit: 0 });
  const runs = useRequest("workflow.run.search", { workflows: NAMES, since: "90d", limit: 100 });
  const err = summary.error ?? runs.error;
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">Workflow runs (last 90 days)</h2>
      {err && <ErrorBox error={err} />}
      {summary.data && (
        <div className="grid gap-3 sm:grid-cols-2">
          {summary.data.data.workflows.map((w) => (
            <Card key={w.workflowId}>
              <CardHeader><CardTitle className="font-mono text-sm">{w.workflowName}</CardTitle></CardHeader>
              <CardContent>
                <dl className="grid grid-cols-4 gap-3">
                  <Fact label="Runs">{int(w.runs)}</Fact>
                  <Fact label="Succeeded">{int(w.succeeded)}</Fact>
                  <Fact label="Failed">{int(w.failed)}</Fact>
                  <Fact label="Running">{int(w.running)}</Fact>
                </dl>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {runs.loading && !runs.data && <Loading />}
      {runs.data && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Started</TableHead>
              <TableHead>Workflow</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Inputs</TableHead>
              <TableHead>Failed step</TableHead>
              <TableHead className="text-right">Duration</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.data.data.results.map((r) => (
              <TableRow key={r.runId}>
                <TableCell className="text-xs"><Link to={{ view: "runs", runId: r.runId }}>{when(r.startedAt)}</Link></TableCell>
                <TableCell className="font-mono text-xs">{r.workflowName}</TableCell>
                <TableCell>
                  <RunStatus status={r.status} />
                  {r.status === "running" && r.stepProgress && (
                    <span className="ml-2 text-xs text-muted-foreground">{r.stepProgress.completed}/{r.stepProgress.total}</span>
                  )}
                </TableCell>
                <TableCell className="max-w-xs truncate font-mono text-xs text-muted-foreground">
                  {r.inputs ? Object.entries(r.inputs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ") : ""}
                </TableCell>
                <TableCell className="max-w-xs truncate text-xs text-muted-foreground" title={r.failureReason ?? ""}>{r.failedStep ?? ""}</TableCell>
                <TableCell className="text-right text-xs tabular-nums">{duration(r.duration)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export function Runs({ runId }: { runId?: string }) {
  return runId ? <RunDetail runId={runId} /> : <RunList />;
}
