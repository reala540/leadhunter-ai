import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { applyLeadFilters, applyStep, batchIds, isDone, orderLeads, parseLeadFilters } from "../../lib/lead-filters";
import { websiteEvidenceLabels } from "../../lib/locations";
import { verdictLabels } from "../../lib/verify";
import { quotaText, sendingQuota } from "../../lib/quota";
import { Flash } from "../flash";
import { reviewLabels, stageLabels } from "../labels";
import { SelectAll } from "../components/select-all";
import { Pager } from "../components/pager";
import { PersistentSelection } from "../components/persistent-selection";
import { Shell } from "../shell";
import { bulkUpdate, clearLeads, researchLeads, researchUnresearched } from "../workflow";
import { ConfirmButton } from "../components/confirm-button";
import { BatchRunner } from "../components/batch-runner";
import { BackgroundWork } from "../components/background-work";

const pageSize = 50;
type Params = { done?: string; pick?: string; batch?: string; saved?: string; back?: string; region?: string; source?: string; q?: string; verdict?: string; review?: string; stage?: string; step?: string; page?: string; sort?: string; country?: string; city?: string; email?: string; error?: string; notice?: string };
const stepTitles: Record<string, string> = { research: "Need deep research", possible: "Possible website: check yourself", draft: "Ready to draft", call: "No email: call or message instead" };

export default async function Leads({ searchParams }: { searchParams: Promise<Params> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const filters = parseLeadFilters(params);
  const { q: search, country, region, city, email, source, verdict, review, stage, sort } = filters;
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= 10000 ? requested : 1;

  // "What's left": the leads still to do (not emailed, not marked Not a fit / Do not contact), by step.
  const head = { count: "exact", head: true } as const;
  const todo = () => db.from("lead_list").select("id", head).eq("stage", "prospect").not("review_status", "in", "(poor_fit,do_not_contact)");
  const [onlyIds, doneCount, needResearch, possible, readyCount, byPhone, bySocial, drafts, approved, quota, todoTotal] = await Promise.all([
    batchIds(db, filters.batch, filters.pick),
    db.from("lead_list").select("id", head).or("stage.neq.prospect,review_status.in.(poor_fit,do_not_contact)"),
    applyStep(todo(), "research"),
    applyStep(todo(), "possible"),
    applyStep(todo(), "draft"),
    applyStep(todo(), "call").eq("has_phone", true),
    applyStep(todo(), "call").eq("has_phone", false).eq("has_social", true),
    db.from("messages").select("id", head).eq("status", "draft"),
    db.from("messages").select("id", head).eq("status", "approved").eq("sequence_step", 0),
    sendingQuota(db),
    todo(),
  ]);

  // "Draft all": every lead ready to draft, with no limit. The database returns at most 1,000 rows per request, so they
  // are read in pages of 1,000 at the same time (up to 25,000; each page is one of Cloudflare's ~50 requests per page).
  const readyTotal = Math.min(readyCount.count ?? 0, 25_000);
  const readyPages = await Promise.all(Array.from({ length: Math.ceil(readyTotal / 1000) }, (_, index) =>
    applyStep(db.from("lead_list").select("id").eq("stage", "prospect").not("review_status", "in", "(poor_fit,do_not_contact)"), "draft")
      .order("id").range(index * 1000, index * 1000 + 999)));
  const readyIds = [...new Set(readyPages.flatMap((page) => (page.data ?? []).map((lead) => lead.id as string)))];

  const filtered = applyLeadFilters(db.from("lead_list").select("id,name,city,region,country,website_verdict,review_status,stage,email,phone,research_at", { count: "exact" }), filters);
  const query = onlyIds ? filtered.in("id", onlyIds) : filtered;
  const backToSearch = typeof params.back === "string" && /^\/discover(\?[\w=&%.:+-]*)?$/.test(params.back) ? params.back : null;
  const { data, error, count } = await orderLeads(query, filters).range((page - 1) * pageSize, page * pageSize - 1);
  // Every lead in this list (all pages): ticks kept for anything else are dropped.
  const listed = applyLeadFilters(db.from("lead_list").select("id"), filters);
  const { data: listIds } = await (onlyIds ? listed.in("id", onlyIds) : listed).limit(2000);
  const reach = new Map<string, Set<string>>();
  if (data?.length) {
    const { data: contactRows } = await db.from("business_contacts").select("business_id,kind").in("business_id", data.map((row) => row.id)).neq("status", "rejected");
    for (const row of contactRows ?? []) reach.set(row.business_id, (reach.get(row.business_id) ?? new Set()).add(row.kind));
  }
  const reachLabel = (row: { id: string; phone: string | null; email: string | null }) => {
    const kinds = reach.get(row.id) ?? new Set<string>();
    if (row.phone) kinds.add("phone");
    if (row.email) kinds.add("email");
    return [kinds.has("email") && "✉ Email", kinds.has("phone") && "☎ Phone", kinds.has("social") && "💬 Social"].filter(Boolean).join(" · ") || "None yet";
  };
  const pageLink = (number: number) => "/leads?" + new URLSearchParams({ ...filters, page: String(number) });
  const returnPath = "/leads?" + new URLSearchParams({ ...filters, page: String(page) });
  // One selection per list (the same filters on any page).
  const selectionScope = new URLSearchParams(filters).toString();
  const allToDo = !filters.done && !Object.entries(filters).some(([key, value]) => value && key !== "sort" && value !== "contact");
  const title = filters.done ? "Done: emailed or finished" : filters.step ? stepTitles[filters.step] : filters.pick ? "Your researched leads, ready for the next step"
    : filters.batch ? "The businesses you just saved" : filters.saved === "today" ? "Saved today" : filters.saved === "week" ? "Saved this week" : "My leads";
  // Each step: its name, its count (a link to those leads when there are any) and at most one button.
  const row = (label: string, value: React.ReactNode, href: string | null, action: React.ReactNode) =>
    <li className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 py-2 last:border-0 dark:border-slate-800">
      <span>{label}: {href ? <Link href={href}><strong>{value}</strong></Link> : <strong>{value}</strong>}</span>{action}</li>;

  return <Shell>
    <h1>{title}</h1>
    {!allToDo && !filters.done && <p className="text-sm">This list: {count ?? 0} lead{count === 1 ? "" : "s"} · all to do: {todoTotal.count ?? 0} ·{" "}
      <Link href="/leads">Show all to do</Link></p>}
    <Flash error={params.error} notice={params.notice} />
    <div className="actions">
      {backToSearch && <Link className="button secondary" href={backToSearch}>← Back to your search</Link>}
      <Link className={allToDo ? "button" : "button secondary"} href="/leads">To do</Link>
      <Link className={filters.done ? "button" : "button secondary"} href="/leads?done=1">Done ({doneCount.count ?? 0})</Link>
    </div>

    <BackgroundWork db={db} />

    {!filters.done && <section className="panel" aria-labelledby="left-heading">
      <h2 id="left-heading" className="text-base">What&apos;s left</h2>
      <ul className="text-sm">
        {row("1. Need deep research", needResearch.count ?? 0, (needResearch.count ?? 0) > 0 ? "/leads?step=research" : null, (needResearch.count ?? 0) > 0 &&
          <form action={researchUnresearched}><button className="small">🔎 Deep research all {Math.min(needResearch.count ?? 0, 200)}</button></form>)}
        {(possible.count ?? 0) > 0 && row("Possible website: check yourself", possible.count ?? 0, "/leads?step=possible", null)}
        {row("2. Ready to draft", readyCount.count ?? 0, (readyCount.count ?? 0) > 0 ? "/leads?step=draft" : null, (readyCount.count ?? 0) > 0 &&
          <BatchRunner label={`✉ Draft all ${readyIds.length.toLocaleString()}`} busyLabel="Drafting" ids={readyIds} job="draft" size={3}
            className="small" next={{ href: "/outreach?status=draft", label: "Review the drafts →" }} />)}
        {row("3. Drafts waiting for your approval", drafts.count ?? 0, (drafts.count ?? 0) > 0 ? "/outreach?status=draft" : null, null)}
        {row("4. Ready to send", <>{approved.count ?? 0} <span className="font-normal">· {quotaText(quota)}</span></>,
          (approved.count ?? 0) > 0 ? "/outreach" : null, null)}
        {((byPhone.count ?? 0) + (bySocial.count ?? 0)) > 0 && row("No email: call or message instead",
          `${byPhone.count ?? 0} by phone · ${bySocial.count ?? 0} on social media`, "/leads?step=call", null)}
      </ul>
      <p className="mt-1 text-xs">Click a number to see those leads. Deep research sorts leads by itself: a website → removed · no website → ready to draft · possible website → you check.</p>
    </section>}

    <details className="panel" open={Boolean(search || review || stage || country || region || city || source || filters.saved || verdict)}>
    <summary className="cursor-pointer font-semibold">Search and filters</summary>
    <form className="mt-3 flex flex-wrap items-end gap-4" action="/leads">
      <label>Business name<input name="q" defaultValue={search} maxLength={100} /></label>
      <label>Saved<select name="saved" defaultValue={filters.saved}><option value="">Any time</option><option value="today">Today</option><option value="week">This week</option></select></label>
      <label>Website<select name="verdict" defaultValue={verdict}><option value="">Any</option><option value="prospects">Likely needs a website</option>
        {Object.entries(verdictLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Review<select name="review" defaultValue={review}><option value="">Any review status</option>
        {Object.entries(reviewLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Stage<select name="stage" defaultValue={stage}><option value="">Any stage</option>
        {Object.entries(stageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Country<select name="country" defaultValue={country}><option value="">Any country</option><option value="US">United States</option><option value="GB">United Kingdom</option><option value="CA">Canada</option><option value="AU">Australia</option></select></label>
      <label>State / Province / Region<input name="region" defaultValue={region} maxLength={100} placeholder="e.g. Texas" /></label>
      <label>City<input name="city" defaultValue={city} maxLength={100} /></label>
      <label>Source website evidence<select name="source" defaultValue={source}><option value="">Any website status</option>
        {Object.entries(websiteEvidenceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="flex-row"><input name="email" type="checkbox" value="1" defaultChecked={Boolean(email)} /> Only leads with an email address</label>
      <label>Sort by<select name="sort" defaultValue={sort}><option value="contact">Email first, then phone, then social</option><option value="discovered_at">Newest first</option><option value="name">Business name</option></select></label>
      <button>Apply filters</button>
      <Link className="button secondary" href="/leads">Clear filters</Link>
      {Boolean(count) && <Link className="button secondary" href={"/leads/export?" + new URLSearchParams(filters)} download prefetch={false}>Export {count} as CSV</Link>}
    </form>
    </details>

    {error ? <p role="alert" className="notice">Leads could not be loaded. Refresh to retry.</p> : data?.length ? <>
      {!filters.done && <form id="bulk" action={bulkUpdate} className="panel space-y-3">
        <input type="hidden" name="return" value={returnPath} />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <SelectAll key={"all:" + returnPath} name="ids" showCount={false} />
          <PersistentSelection key={returnPath} name="ids" storageKey={"leads:" + selectionScope} validIds={(listIds ?? []).map((lead) => lead.id)} />
          <span className="text-slate-500">of {count} in this list</span>
        </div>
        <div className="actions">
          <button formAction={researchLeads} className="secondary" title="AI models search Google for each lead's own website">🔎 Deep research</button>
          <BatchRunner label="✉ Draft emails" busyLabel="Drafting" name="ids" job="draft" size={3} next={{ href: "/outreach?status=draft", label: "Review the drafts →" }} />
          <ConfirmButton formAction={clearLeads} name="mode" value="selected" question="Remove the ticked leads from My leads? Leads you already emailed are kept.">Remove</ConfirmButton>
        </div>
        <details className="text-sm"><summary className="cursor-pointer">More actions</summary>
          <div className="actions mt-2">
            <button name="action" value="qualified" className="secondary">Mark qualified</button>
            <button name="action" value="poor_fit" className="secondary">Not a fit</button>
            <button name="action" value="do_not_contact" className="secondary">Do not contact</button>
            <ConfirmButton formAction={clearLeads} name="mode" value="all" className="secondary"
              question={`Remove ALL ${count ?? 0} leads in this view? This cannot be undone. Leads you already emailed are kept.`}>Remove all {count ?? 0} in this view</ConfirmButton>
          </div>
        </details>
      </form>}
      <div className="panel overflow-x-auto">
        <table className="lead-table w-full text-sm"><caption className="sr-only">Business leads</caption>
          <thead><tr><th><span className="sr-only">Select</span></th><th>Business</th><th>Result</th><th>How to reach</th></tr></thead>
          <tbody>{data.map((lead) => <tr key={lead.id}>
            <td>{isDone(lead) ? <span className="text-xs" title={lead.stage !== "prospect" ? "Already emailed or contacted" : "Finished"}>{lead.stage !== "prospect" ? "✉ Done" : "Done"}</span>
              : lead.website_verdict === "owned"
              ? <input type="checkbox" disabled className="h-5 w-5" title="Has a website — cannot be selected" aria-label={lead.name + " has a website and cannot be selected"} />
              : <input type="checkbox" name="ids" value={lead.id} form="bulk" defaultChecked={Boolean(filters.batch || filters.pick)} className="h-5 w-5 cursor-pointer" aria-label={"Select " + lead.name} />}</td>
            <th scope="row"><Link href={"/leads/" + lead.id + "?" + new URLSearchParams({ from: returnPath })}>{lead.name}</Link>
              <span className="block text-xs font-normal">{[lead.city, lead.region].filter(Boolean).join(", ")}</span></th>
            <td data-label="Result"><span className={"badge " + (lead.website_verdict === "no_website_found" ? "good" : ["ambiguous", "unreachable", "parked", "third_party_only"].includes(lead.website_verdict) ? "warn" : "")}>
              {verdictLabels[lead.website_verdict as keyof typeof verdictLabels]}</span>
              <span className="block text-xs">{lead.research_at ? "🔎 Researched" : "Not researched yet"}{lead.review_status === "qualified" ? " · Qualified" : ""}{lead.stage !== "prospect" ? " · " + stageLabels[lead.stage as keyof typeof stageLabels] : ""}</span></td>
            <td data-label="How to reach">{reachLabel(lead)}</td>
          </tr>)}</tbody>
        </table>
      </div></> : <div className="panel space-y-3"><p>No leads match this view.</p><Link className="button" href="/discover">Find businesses</Link></div>}
    <Pager label="Lead pages" page={page} last={Math.min(10000, Math.max(page, Math.ceil((count ?? 0) / pageSize)))} href={pageLink} />
  </Shell>;
}
