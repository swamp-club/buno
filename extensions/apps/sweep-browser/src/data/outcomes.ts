/** Theme colours and labels for each workflow's outcomes. Order is the order bars and legends use. */
export interface OutcomeStyle {
  outcome: string;
  label: string;
  color: string;
}

const C = {
  ok: "var(--swamp-success)",
  bad: "var(--swamp-danger)",
  warn: "var(--swamp-warning)",
  info: "var(--swamp-info)",
  off: "var(--swamp-cancelled)",
};

export const REGISTRY_OUTCOMES: OutcomeStyle[] = [
  { outcome: "ok", label: "Loaded", color: C.ok },
  { outcome: "no-entries", label: "No entries", color: C.info },
  { outcome: "load-failed", label: "Load failed", color: C.bad },
  { outcome: "pull-failed", label: "Pull failed", color: C.warn },
  { outcome: "timeout", label: "Timeout", color: C.off },
  { outcome: "error", label: "Error", color: C.bad },
  { outcome: "crash", label: "Crash", color: C.bad },
];

export const REPO_OUTCOMES: OutcomeStyle[] = [
  { outcome: "match", label: "Match", color: C.ok },
  { outcome: "regressions", label: "Differences", color: C.bad },
  { outcome: "baseline-failed", label: "Deno failed", color: C.warn },
  { outcome: "no-tests", label: "No tests", color: C.info },
  { outcome: "clone-failed", label: "Clone failed", color: C.warn },
  { outcome: "timeout", label: "Timeout", color: C.off },
  { outcome: "error", label: "Error", color: C.bad },
  { outcome: "crash", label: "Crash", color: C.bad },
];

const ALL = new Map([...REGISTRY_OUTCOMES, ...REPO_OUTCOMES].map((o) => [o.outcome, o]));

export function outcomeStyle(outcome: string): OutcomeStyle {
  return ALL.get(outcome) ?? { outcome, label: outcome, color: C.off };
}

/** Counts in the given order, then any outcome the order does not know, so nothing is dropped. */
export function orderedCounts(styles: OutcomeStyle[], counts: Record<string, number>): (OutcomeStyle & { count: number })[] {
  const out = styles.filter((s) => (counts[s.outcome] ?? 0) > 0).map((s) => ({ ...s, count: counts[s.outcome]! }));
  for (const [k, n] of Object.entries(counts)) {
    if (n > 0 && !styles.some((s) => s.outcome === k)) out.push({ ...outcomeStyle(k), count: n });
  }
  return out;
}

/** Outcome counts of a result set. */
export function tally(items: { outcome: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[i.outcome] = (out[i.outcome] ?? 0) + 1;
  return out;
}
