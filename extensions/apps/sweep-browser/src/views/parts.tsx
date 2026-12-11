import type { ReactNode } from "react";
import { useCopyText, useSwamp } from "@swamp-club/app-sdk/react";
import { Alert, AlertDescription, AlertTitle, Badge, Button, cn, Input, NativeSelect, NativeSelectOption } from "@swamp-club/ui";
import { href, type Route } from "../data/routes.ts";
import { int } from "../data/format.ts";
import { type OutcomeStyle, outcomeStyle } from "../data/outcomes.ts";
import { useSweeps } from "../state.tsx";
import { type Workflow, WORKFLOWS } from "../data/types.ts";

/** An in-app link: updates the dashboard's address so the view can be bookmarked. */
export function Link({ to, children, className }: { to: Route; children: ReactNode; className?: string }) {
  const { navigate } = useSwamp();
  const path = href(to);
  return (
    <a
      href={`#${path}`}
      className={cn("text-primary underline-offset-4 hover:underline", className)}
      onClick={(e) => {
        e.preventDefault();
        navigate(path);
      }}
    >
      {children}
    </a>
  );
}

export function OutcomeBadge({ outcome }: { outcome: string }) {
  const s = outcomeStyle(outcome);
  return (
    <Badge variant="outline" className="gap-1.5 whitespace-nowrap">
      <i className="inline-block h-2 w-2 rounded-full" style={{ background: s.color }} aria-hidden />
      {s.label}
    </Badge>
  );
}

/** A labelled stacked bar of outcome counts; each part is also listed with its number. */
export function OutcomeBar({ parts, label }: { parts: (OutcomeStyle & { count: number })[]; label: string }) {
  const total = parts.reduce((n, p) => n + p.count, 0);
  return (
    <div>
      <div className="flex h-3 w-full overflow-hidden rounded-sm bg-muted" role="img" aria-label={label}>
        {parts.map((p) => (
          <div key={p.outcome} style={{ width: `${(p.count / Math.max(total, 1)) * 100}%`, background: p.color }} title={`${p.label}: ${p.count}`} />
        ))}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {parts.map((p) => (
          <li key={p.outcome} className="inline-flex items-center gap-1.5">
            <i className="inline-block h-2 w-2 rounded-sm" style={{ background: p.color }} aria-hidden />
            {p.label} <span className="font-medium tabular-nums text-foreground">{int(p.count)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return <p className="p-2 text-sm text-muted-foreground">{what}…</p>;
}

export function ErrorBox({ error }: { error: string }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Could not read the data</AlertTitle>
      <AlertDescription className="whitespace-pre-wrap break-words">{error}</AlertDescription>
    </Alert>
  );
}

export function Note({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <Alert>
      {title && <AlertTitle>{title}</AlertTitle>}
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

/** A command to copy, for actions the app leaves to the CLI. */
export function CopyCommand({ command }: { command: string }) {
  const { copy, status, supported } = useCopyText();
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-xs">{command}</code>
      {supported && (
        <Button size="xs" variant="outline" onClick={() => copy(command)}>
          {status === "copied" ? "Copied" : "Copy"}
        </Button>
      )}
    </div>
  );
}

/** Picks the code tag a workflow's views show. */
export function TagPicker({ wf }: { wf: Workflow }) {
  const { tags, tag, setTag } = useSweeps();
  const list = tags[wf];
  if (list.length === 0) return null;
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      {WORKFLOWS[wf].label} code tag
      <NativeSelect size="sm" value={tag[wf] ?? ""} onChange={(e) => setTag(wf, e.target.value)} aria-label={`${WORKFLOWS[wf].label} code tag`}>
        {list.map((t, i) => (
          <NativeSelectOption key={t.tag} value={t.tag}>
            {t.tag}
            {i === 0 ? " (newest)" : ""}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );
}

export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <Input
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className="h-8 max-w-xs"
    />
  );
}

/** A select of options with counts; "__any" stands for no filter (the kit's selects refuse ""). */
export function FilterSelect(
  { label, value, onChange, options }: {
    label: string;
    value: string;
    onChange: (v: string) => void;
    options: { value: string; label: string; count?: number }[];
  },
) {
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      {label}
      <NativeSelect size="sm" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <NativeSelectOption value="__any">Any</NativeSelectOption>
        {options.map((o) => (
          <NativeSelectOption key={o.value} value={o.value}>
            {o.label}
            {o.count !== undefined ? ` (${int(o.count)})` : ""}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );
}

export function Pager({ page, pages, onPage, total }: { page: number; pages: number; onPage: (p: number) => void; total: number }) {
  if (pages <= 1) return <p className="text-xs text-muted-foreground">{int(total)} shown</p>;
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <Button size="xs" variant="outline" disabled={page === 0} onClick={() => onPage(page - 1)}>
        Previous
      </Button>
      Page {page + 1} of {pages} ({int(total)} rows)
      <Button size="xs" variant="outline" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>
        Next
      </Button>
    </div>
  );
}

/** A label and value pair for detail headers. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate text-sm font-medium tabular-nums">{children}</dd>
    </div>
  );
}

export function Pre({ children }: { children: ReactNode }) {
  return <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs">{children}</pre>;
}

/** Sortable column header. */
export function SortHead<K extends string>(
  { k, sort, setSort, children, className }: {
    k: K;
    sort: { key: K; desc: boolean };
    setSort: (s: { key: K; desc: boolean }) => void;
    children: ReactNode;
    className?: string;
  },
) {
  const active = sort.key === k;
  return (
    <button
      type="button"
      className={cn("inline-flex items-center gap-1 font-medium", className)}
      onClick={() => setSort({ key: k, desc: active ? !sort.desc : false })}
    >
      {children}
      <span className="text-muted-foreground" aria-hidden>{active ? (sort.desc ? "↓" : "↑") : ""}</span>
    </button>
  );
}

const RUN_COLORS: Record<string, string> = {
  succeeded: "var(--swamp-success)",
  failed: "var(--swamp-danger)",
  interrupted: "var(--swamp-danger)",
  running: "var(--swamp-running)",
  pending: "var(--swamp-running)",
  cancelled: "var(--swamp-cancelled)",
  suspended: "var(--swamp-warning)",
};

/** A workflow run's status. */
export function RunStatus({ status }: { status: string }) {
  return (
    <Badge variant="outline" className="gap-1.5 whitespace-nowrap">
      <i className="inline-block h-2 w-2 rounded-full" style={{ background: RUN_COLORS[status] ?? "var(--swamp-cancelled)" }} aria-hidden />
      {status}
    </Badge>
  );
}
