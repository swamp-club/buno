import { useSwamp } from "@swamp-club/app-sdk/react";
import { Badge, cn } from "@swamp-club/ui";
import { parseRoute, type Route, section } from "./data/routes.ts";
import { SweepsProvider } from "./state.tsx";
import { Compare } from "./views/Compare.tsx";
import { ExtensionDetail } from "./views/ExtensionDetail.tsx";
import { Extensions } from "./views/Extensions.tsx";
import { Overview } from "./views/Overview.tsx";
import { Link } from "./views/parts.tsx";
import { RepoDetail } from "./views/RepoDetail.tsx";
import { Repos } from "./views/Repos.tsx";
import { Runs } from "./views/Runs.tsx";
import { Skips } from "./views/Skips.tsx";
import { Tests } from "./views/Tests.tsx";

const TABS: { key: string; label: string; to: Route }[] = [
  { key: "overview", label: "Overview", to: { view: "overview" } },
  { key: "extensions", label: "Extensions", to: { view: "extensions" } },
  { key: "repos", label: "Repositories", to: { view: "repos" } },
  { key: "skips", label: "Skipped tests", to: { view: "skips" } },
  { key: "compare", label: "Compare", to: { view: "compare", workflow: "repos" } },
  { key: "runs", label: "Runs", to: { view: "runs" } },
];

function View({ route }: { route: Route }) {
  switch (route.view) {
    case "overview":
      return <Overview />;
    case "extensions":
      return <Extensions />;
    case "extension":
      return <ExtensionDetail key={route.name} name={route.name} />;
    case "repos":
      return <Repos />;
    case "repo":
      return <RepoDetail key={route.name} name={route.name} />;
    case "tests":
      return <Tests key={route.name} name={route.name} />;
    case "skips":
      return <Skips />;
    case "compare":
      return <Compare workflow={route.workflow} a={route.a} b={route.b} />;
    case "runs":
      return <Runs key={route.runId ?? ""} runId={route.runId} />;
  }
}

export function App() {
  const { app, connected, path } = useSwamp();
  const route = parseRoute(path);
  const current = section(route);
  return (
    <SweepsProvider>
      <main className="flex flex-col gap-4 p-4">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold">{app.title}</h1>
            <p className="text-xs text-muted-foreground">
              Results of the buno <code>registry-sweep</code> and <code>repo-tests</code> workflows.
            </p>
          </div>
          {!connected && <Badge variant="outline">Reconnecting</Badge>}
        </header>
        <nav className="flex flex-wrap gap-1 border-b border-border" aria-label="Views">
          {TABS.map((t) => (
            <Link
              key={t.key}
              to={t.to}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm text-muted-foreground no-underline hover:text-foreground hover:no-underline",
                current === t.key && "border-primary font-medium text-foreground",
                current !== t.key && "border-transparent",
              )}
            >
              {t.label}
            </Link>
          ))}
        </nav>
        <View route={route} />
      </main>
    </SweepsProvider>
  );
}
