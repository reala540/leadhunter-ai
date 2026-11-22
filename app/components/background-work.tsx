import Link from "next/link";
import type { requireAdmin } from "../../lib/auth";
import { AutoRefresh } from "./auto-refresh";

type Db = Awaited<ReturnType<typeof requireAdmin>>;

// A run that has said nothing for this long has died (the GitHub job was stopped); it is not shown as running.
const STALE_MS = 3 * 60 * 60 * 1000;

type Item = { key: string; text: React.ReactNode; done?: number; total?: number; href?: string };

const staleBefore = () => new Date(Date.now() - STALE_MS).toISOString();

type Queued = { identity: string; research_at: string | null; research_requested_at: string | null };
// Businesses asked for deep research that have no answer yet (a business saved as a lead counts once).
const waiting = (...lists: (Queued[] | null)[]) => new Set(lists.flatMap((rows) => rows ?? [])
  .filter((row) => row.research_requested_at && (!row.research_at || Date.parse(row.research_at) < Date.parse(row.research_requested_at)))
  .map((row) => row.identity)).size;

// "Running now": every job working in the background (deep research, website checks, loading new businesses), with
// its progress. Refreshes itself while something is running and disappears when nothing is.
export async function BackgroundWork({ db }: { db: Db }) {
  const since = staleBefore();
  const [runs, loading, queuedLeads, queuedPlaces] = await Promise.all([
    db.from("enrichment_runs").select("kind,status,processed,summary,started_at").eq("status", "running").gte("started_at", since)
      .order("started_at", { ascending: false }).limit(5),
    db.from("datasets").select("region_name,region,started_at").eq("status", "loading").gte("started_at", since).limit(3),
    db.from("businesses").select("identity,research_at,research_requested_at").gte("research_requested_at", since).limit(1000),
    db.from("active_places").select("identity,research_at,research_requested_at").gte("research_requested_at", since).limit(1000),
  ]);

  const items: Item[] = [];
  const research = (runs.data ?? []).find((run) => run.kind === "research");
  if (research) {
    const summary = (research.summary ?? {}) as Record<string, number>;
    const total = Number(summary.total) || 0;
    const parts = [summary.website && `${summary.website} had a website (removed)`, summary.none && `${summary.none} no website`,
      summary.unsure && `${summary.unsure} possible`].filter(Boolean).join(" · ");
    items.push({ key: "research", done: research.processed, total,
      text: <>🔎 <strong>Deep research</strong>: {research.processed}{total ? ` of ${total}` : ""} done{parts ? ` — ${parts}` : ""}</>,
      href: "/research?" + new URLSearchParams({ since: research.started_at, back: "/leads" }) });
  } else {
    const queued = waiting(queuedLeads.data, queuedPlaces.data);
    if (queued) items.push({ key: "queued", text: <>🔎 <strong>Deep research</strong>: {queued} waiting — starting in a minute or two</> });
  }
  for (const run of (runs.data ?? []).filter((item) => item.kind === "webcheck").slice(0, 1))
    items.push({ key: "webcheck", text: <>🌐 <strong>Website check</strong>: {run.processed.toLocaleString()} businesses checked so far</> });
  for (const dataset of loading.data ?? [])
    items.push({ key: "load-" + dataset.region, text: <>📥 <strong>Loading new businesses</strong> for {dataset.region_name ?? dataset.region}</> });

  if (!items.length) return null;
  return <section className="panel border-emerald-300 dark:border-emerald-800" aria-live="polite" aria-labelledby="running-heading">
    <AutoRefresh seconds={20} active />
    <h2 id="running-heading" className="text-base">⏳ Running now</h2>
    <ul className="space-y-3 text-sm">
      {items.map((item) => <li key={item.key} className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2"><span>{item.text}</span>
          {item.href && <Link className="button small secondary" href={item.href}>Watch</Link>}</div>
        {item.total ? <progress className="h-2 w-full accent-emerald-600" max={item.total} value={item.done ?? 0}>{item.done} of {item.total}</progress> : null}
      </li>)}
    </ul>
    <p className="mt-2 text-xs">This box updates itself every 20 seconds and goes away when everything is finished.</p>
  </section>;
}
