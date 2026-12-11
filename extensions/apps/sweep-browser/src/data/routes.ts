/** The app's views, addressed by the part of the URL after /apps/@buno/sweep-browser. */
export type Route =
  | { view: "overview" }
  | { view: "extensions" }
  | { view: "extension"; name: string }
  | { view: "repos" }
  | { view: "repo"; name: string }
  | { view: "tests"; name: string }
  | { view: "skips" }
  | { view: "compare"; workflow: "registry" | "repos"; a?: string; b?: string }
  | { view: "runs"; runId?: string };

const seg = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function parseRoute(path: string): Route {
  const [pathname = "", query = ""] = path.split("?");
  const parts = pathname.split("/").filter(Boolean).map(seg);
  const q = new URLSearchParams(query);
  switch (parts[0]) {
    case "extensions":
      return parts[1] ? { view: "extension", name: parts[1] } : { view: "extensions" };
    case "repos":
      if (parts[1] && parts[2] === "tests") return { view: "tests", name: parts[1] };
      return parts[1] ? { view: "repo", name: parts[1] } : { view: "repos" };
    case "skips":
      return { view: "skips" };
    case "compare":
      return {
        view: "compare",
        workflow: parts[1] === "registry" ? "registry" : "repos",
        a: q.get("a") ?? undefined,
        b: q.get("b") ?? undefined,
      };
    case "runs":
      return parts[1] ? { view: "runs", runId: parts[1] } : { view: "runs" };
    default:
      return { view: "overview" };
  }
}

export function href(r: Route): string {
  const e = encodeURIComponent;
  switch (r.view) {
    case "overview":
      return "/";
    case "extensions":
      return "/extensions";
    case "extension":
      return `/extensions/${e(r.name)}`;
    case "repos":
      return "/repos";
    case "repo":
      return `/repos/${e(r.name)}`;
    case "tests":
      return `/repos/${e(r.name)}/tests`;
    case "skips":
      return "/skips";
    case "compare": {
      const q = new URLSearchParams();
      if (r.a) q.set("a", r.a);
      if (r.b) q.set("b", r.b);
      const s = q.toString();
      return `/compare/${r.workflow}${s ? `?${s}` : ""}`;
    }
    case "runs":
      return r.runId ? `/runs/${e(r.runId)}` : "/runs";
  }
}

/** The tab a route belongs to. */
export function section(r: Route): string {
  switch (r.view) {
    case "extension":
      return "extensions";
    case "repo":
    case "tests":
      return "repos";
    default:
      return r.view;
  }
}

/**
 * An extension's data name, as registry_sweep.ts `slugOf` makes it:
 * `@scope/name/sub` → `scope--name--sub`.
 */
export function slugOf(name: string): string {
  return name.replace(/^@/, "").replace(/\//g, "--").replace(/[^A-Za-z0-9._-]/g, "_");
}
