import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { publicLink } from "../../lib/discovery";
import { Shell } from "../shell";
import { saveStoredPlaces, startResearchNow } from "../workflow";
import { AutoRefresh } from "../components/auto-refresh";
import { SelectAll } from "../components/select-all";

type Params = { since?: string; back?: string; start?: string };
// pick: the tick-box value — a business from Find businesses ("<place id>", saved as a lead when ticked) or an
// existing lead ("lead:<id>"); href: an existing lead's page.
type Row = { key: string; name: string; place: string; href: string | null; pick: string | null; done: boolean;
  status: "website" | "none" | "unsure" | null; url: string | null; note: string };

const resultLabels = {
  website: ["Has a website", ""],
  none: ["No official website found in this search", "good"],
  unsure: ["Possible website — you decide", "warn"],
} as const;
const findingToStatus: Record<string, Row["status"]> = { official_website: "website", no_official_found: "none", possible_website: "unsure" };

const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString();

// Follows a deep-research run live: refreshes itself until every business has its final answer, then shows the summary.
export default async function Research({ searchParams }: { searchParams: Promise<Params> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const sinceTime = Date.parse(params.since ?? "");
  const since = Number.isFinite(sinceTime) ? new Date(sinceTime).toISOString() : dayAgo();
  const back = typeof params.back === "string" && /^\/(discover|leads)(\/[\w-]*)*(\?[\w=&%.:+-]*)?(#[\w-]+)?$/.test(params.back) ? params.back : "/discover";

  const [places, leads, runs] = await Promise.all([
    db.from("active_places").select("id,identity,name,city_name,subdivision_name,research_status,research_url,research_note,research_at,research_requested_at")
      .gte("research_requested_at", since).order("name").limit(300),
    db.from("businesses").select("id,identity,name,city,region,research_at,research_requested_at").gte("research_requested_at", since).order("name").limit(300),
    db.from("enrichment_runs").select("status,processed,summary,started_at,finished_at,error").eq("kind", "research").gte("started_at", since)
      .order("started_at", { ascending: false }).limit(1),
  ]);
  const checks = leads.data?.length ? (await db.from("verification_checks").select("business_id,verdict,url,reasoning,checked_at").eq("method", "deep_research")
    .in("business_id", leads.data.map((lead) => lead.id)).order("checked_at", { ascending: false })).data ?? [] : [];

  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const lead of leads.data ?? []) {
    seen.add(lead.identity);
    const check = checks.find((item) => item.business_id === lead.id);
    const done = Boolean(lead.research_at && lead.research_at >= lead.research_requested_at!);
    rows.push({ key: lead.id, name: lead.name, place: [lead.city, lead.region].filter(Boolean).join(", "), href: "/leads/" + lead.id, pick: "lead:" + lead.id, done,
      status: done && check ? findingToStatus[check.verdict] ?? null : null, url: done ? check?.url ?? null : null, note: done ? check?.reasoning ?? "" : "" });
  }
  // Businesses from Find businesses that are already saved open their lead instead of offering a tick box.
  const savedLeads = new Map<string, string>();
  const placeIdentities = (places.data ?? []).map((place) => place.identity).filter((identity) => !seen.has(identity));
  if (placeIdentities.length) {
    const { data } = await db.from("businesses").select("id,identity").in("identity", placeIdentities);
    for (const lead of data ?? []) savedLeads.set(lead.identity, lead.id);
  }
  for (const place of places.data ?? []) {
    if (seen.has(place.identity)) continue;
    seen.add(place.identity);
    const done = Boolean(place.research_at && place.research_at >= place.research_requested_at!);
    const lead = savedLeads.get(place.identity);
    rows.push({ key: place.id, name: place.name, place: [place.city_name, place.subdivision_name].filter(Boolean).join(", "),
      href: lead ? "/leads/" + lead : null, pick: lead ? "lead:" + lead : place.id, done,
      status: done ? place.research_status : null, url: done ? place.research_url : null, note: done ? place.research_note ?? "" : "" });
  }
  const run = runs.data?.[0];
  const finished = rows.filter((row) => row.done);
  const waiting = rows.length - finished.length;
  const runEnded = Boolean(run && run.status !== "running");
  const stopped = typeof (run?.summary as Record<string, unknown> | undefined)?.stopped === "string";
  // Still working while a run is going (or about to start); stop refreshing once all are done or the run has ended.
  const working = waiting > 0 && !runEnded && (Boolean(run) || params.start === "started");
  const count = (status: Row["status"]) => finished.filter((row) => row.status === status).length;
  const query = new URLSearchParams({ since, back });
  const saveable = rows.filter((row) => row.pick).length;

  return <Shell>
    <AutoRefresh seconds={20} active={working} />
    <p><Link href={back}>← Back</Link></p>
    <h1>🔎 Deep research</h1>
    {params.start === "setup_needed" && waiting > 0 && <section className="notice space-y-2" role="alert">
      <p><strong>One setup step is missing, so the research could not start.</strong> The app needs permission to start research on GitHub
        (the <code>GITHUB_DISPATCH_TOKEN</code> secret in Cloudflare). Your {waiting} business{waiting === 1 ? " is" : "es are"} saved on the waiting list.</p>
      <p>See <strong>API_SETUP.md, section 7</strong>, then press the button below.</p>
      <form action={startResearchNow}><input type="hidden" name="since" value={since} /><input type="hidden" name="back" value={back} />
        <button>Start research now</button></form>
    </section>}
    {params.start === "failed" && waiting > 0 && !run && <section className="notice space-y-2" role="alert">
      <p><strong>GitHub did not accept the request to start the research.</strong> Check that the GitHub token is valid and has
        Actions: Read and write for leadhunter-ai, then try again.</p>
      <form action={startResearchNow}><input type="hidden" name="since" value={since} /><input type="hidden" name="back" value={back} />
        <button>Start research now</button></form>
    </section>}
    {run?.status === "failed" && <p role="alert" className="notice">The research run stopped: {run.error}</p>}

    {!rows.length ? <p className="panel">Nothing is being researched. Use the 🔎 Deep research buttons on Find businesses or My leads.</p> : <>
      <section className="panel space-y-2" aria-live="polite">
        {working ? <>
          <p><strong>Researching {rows.length} business{rows.length === 1 ? "" : "es"}…</strong> {finished.length} done, {waiting} to go.</p>
          <progress className="w-full" max={rows.length} value={finished.length} />
          <p className="text-sm">AI models are looking for each business&apos;s own website, opening every site they find and double-checking each one.
            This takes about 1–2 minutes per business; you can leave this page and come back. Results appear below as they finish — you can
            already tick them{run ? "" : " (the run is starting up)"}.</p>
        </> : <>
          <h2>Final result</h2>
          <p><strong>{count("website")}</strong> have a website (removed from your prospects) · <strong>{count("none")}</strong> no official website found ·{" "}
            <strong>{count("unsure")}</strong> possible website — you decide{waiting ? <> · <strong>{waiting}</strong> not researched</> : null}</p>
          {waiting > 0 && runEnded && <p className="text-sm">{stopped
            ? "Today's free Google searches ran out. The rest stay on the waiting list and are researched automatically when the allowance resets."
            : "These could not be researched in this run (for example a model was busy). They stay on the waiting list."}{" "}
            <Link href={"/research?" + query}>Refresh</Link></p>}
          {waiting > 0 && !params.start && <form action={startResearchNow}><input type="hidden" name="since" value={since} />
            <input type="hidden" name="back" value={back} /><button>Start research now for the {waiting} waiting</button></form>}
        </>}
      </section>
      <form action={saveStoredPlaces} className="space-y-3">
        <input type="hidden" name="return" value={back.startsWith("/discover") ? back : "/discover"} />
        {saveable > 0 && <div className="panel space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <SelectAll name="ids" />
            <button name="mode" value="selected">Continue with ticked in My leads →</button>
          </div>
          <p className="text-sm">Businesses with no website found are ticked for you. Businesses with a website cannot be ticked. A possible website is left
            for you: open the link and tick it only if the site is not theirs. The ticked ones open in My leads (new ones are saved first), all selected,
            ready to mark qualified and draft emails.</p>
        </div>}
        <div className="panel overflow-x-auto">
          <table className="w-full text-sm"><caption className="sr-only">Deep research results</caption>
            <thead><tr><th><span className="sr-only">Select</span></th><th>Business</th><th>Result</th><th>Details</th></tr></thead>
            <tbody>{rows.map((row) => <tr key={row.key}>
              <td>{row.pick && row.done && row.status && row.status !== "website"
                /* A new key once the result is in, so "no website found" arrives ticked even while you are on the page. */
                ? <input key={row.pick + "-" + row.status} id={"pick-" + row.key} type="checkbox" name="ids" value={row.pick}
                    defaultChecked={row.status === "none"} className="h-5 w-5 cursor-pointer" aria-label={"Select " + row.name} />
                : row.pick ? <input key={row.pick + "-locked"} type="checkbox" disabled className="h-5 w-5"
                    title={row.status === "website" ? "Has a website — cannot be selected" : "Still being researched"}
                    aria-label={row.name + (row.status === "website" ? " has a website and cannot be selected" : " is still being researched")} />
                : null}</td>
              <th scope="row"><label htmlFor={"pick-" + row.key} className="inline cursor-pointer">{row.name}</label>
                <span className="block text-xs font-normal">{row.place}</span>
                {row.href && <Link className="block text-xs font-normal" href={row.href}>Already in My leads — open</Link>}</th>
              <td>{row.done && row.status ? <span className={"badge " + resultLabels[row.status][1]}>{resultLabels[row.status][0]}</span>
                : <span className="badge">{working ? "Researching…" : "Waiting"}</span>}
                {row.url && <a className="block text-xs" href={publicLink(row.url) ?? "#"} target="_blank" rel="noreferrer">{row.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 50)} ↗</a>}</td>
              <td className="text-xs">{row.note.replace(/^Deep research: /, "").slice(0, 300)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {saveable > 0 && <button name="mode" value="selected">Continue with ticked in My leads →</button>}
      </form>
    </>}
  </Shell>;
}
