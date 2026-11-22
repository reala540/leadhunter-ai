import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { applyLeadFilters, batchIds, isDone, orderLeads, parseLeadFilters } from "../../lib/lead-filters";
import { websiteEvidenceLabels } from "../../lib/locations";
import { verdictLabels } from "../../lib/verify";
import { Flash } from "../flash";
import { reviewLabels, stageLabels } from "../labels";
import { SelectAll } from "../components/select-all";
import { Shell } from "../shell";
import { bulkUpdate, clearLeads, draftBatch, researchLeads } from "../workflow";
import { ConfirmButton } from "../components/confirm-button";
import { BatchRunner } from "../components/batch-runner";

const pageSize = 50;
type Params = { done?: string; pick?: string; batch?: string; saved?: string; back?: string; region?: string; source?: string; q?: string; verdict?: string; review?: string; stage?: string; page?: string; sort?: string; country?: string; city?: string; email?: string; error?: string; notice?: string };

export default async function Leads({ searchParams }: { searchParams: Promise<Params> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const filters = parseLeadFilters(params);
  const { q: search, country, region, city, email, source, verdict, review, stage, sort } = filters;
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= 10000 ? requested : 1;
  const [onlyIds, lastSave, doneCount] = await Promise.all([batchIds(db, filters.batch, filters.pick),
    db.from("discovery_jobs").select("id").gt("imported", 0).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    db.from("lead_list").select("id", { count: "exact", head: true }).or("stage.neq.prospect,review_status.in.(poor_fit,do_not_contact)")]);
  const filtered = applyLeadFilters(db.from("lead_list").select("id,name,city,region,country,category,website_status,website_verdict,review_status,stage,email,phone,discovered_at", { count: "exact" }), filters);
  const query = onlyIds ? filtered.in("id", onlyIds) : filtered;
  const backToSearch = typeof params.back === "string" && /^\/discover(\?[\w=&%.:+-]*)?$/.test(params.back) ? params.back : null;
  const { data, error, count } = await orderLeads(query, filters)
    .range((page - 1) * pageSize, page * pageSize - 1);
  const reach = new Map<string, Set<string>>();
  if (data?.length) {
    const { data: contactRows } = await db.from("business_contacts").select("business_id,kind").in("business_id", data.map((row) => row.id)).neq("status", "rejected");
    for (const row of contactRows ?? []) reach.set(row.business_id, (reach.get(row.business_id) ?? new Set()).add(row.kind));
  }
  const reachLabel = (row: { id: string; phone: string | null; email: string | null }) => {
    const kinds = reach.get(row.id) ?? new Set<string>();
    if (row.phone) kinds.add("phone");
    if (row.email) kinds.add("email");
    return [kinds.has("phone") && "☎ Phone", kinds.has("social") && "💬 Social", kinds.has("email") && "✉ Email"].filter(Boolean).join(" · ") || "None yet";
  };
  const pageLink = (number: number) => "/leads?" + new URLSearchParams({ ...filters, page: String(number) });
  const returnPath = "/leads?" + new URLSearchParams({ ...filters, page: String(page) });
  return <Shell>
    <h1>{filters.done ? "Done: emailed or finished" : filters.pick ? "Your researched leads, ready for the next step" : filters.batch ? "The businesses you just saved" : filters.saved === "today" ? "Saved today" : filters.saved === "week" ? "Saved this week" : "My leads"}</h1>
    <p className="text-sm">Only businesses you saved on Find businesses appear here. Their websites are checked automatically overnight — open one to research it and send an email.</p>
    <Flash error={params.error} notice={params.notice} />
    <div className="actions">
      {backToSearch && <Link className="button secondary" href={backToSearch}>← Back to your search</Link>}
      {lastSave.data && <Link className={filters.batch ? "button" : "button secondary"} href={"/leads?batch=" + lastSave.data.id}>Just saved</Link>}
      <Link className={filters.saved === "today" ? "button" : "button secondary"} href="/leads?saved=today">Saved today</Link>
      <Link className={!filters.batch && !filters.saved && filters.verdict === "prospects" && filters.email ? "button" : "button secondary"} href="/leads?verdict=prospects&email=1">Ready to email</Link>
      <Link className={filters.verdict === "upgrade" ? "button" : "button secondary"} href="/leads?verdict=upgrade">Website upgrades</Link>
      <Link className={!Object.values(filters).some((value) => value && value !== "contact") ? "button" : "button secondary"} href="/leads">All to do</Link>
      <Link className={filters.done ? "button" : "button secondary"} href="/leads?done=1">Done ({doneCount.count ?? 0})</Link>
      <Link className="button secondary" href="/discover">Find more businesses</Link>
    </div>
    {filters.verdict === "prospects" && !filters.batch && <p className="text-sm">“Ready to email” shows leads whose website check is done. Leads saved today appear here after tonight’s check — or open them from <Link href="/leads?saved=today">Saved today</Link>.</p>}
    <details className="panel" open={Boolean(search || review || stage || country || region || city || source)}>
    <summary className="cursor-pointer font-semibold">Search and filters</summary>
    <form className="mt-3 flex flex-wrap items-end gap-4" action="/leads">
      <label>Business name<input name="q" defaultValue={search} maxLength={100} /></label>
      <label>Website verdict<select name="verdict" defaultValue={verdict}><option value="">Any verdict</option><option value="prospects">Likely needs a website</option>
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
    {filters.done ? <p className="text-sm">Leads you already emailed or contacted, or marked Not a fit / Do not contact. They have no tick boxes so they are
      never selected again by mistake. Open one to follow up on a reply or record a deal.</p>
      : <p className="text-sm">Leads you already emailed, or marked Not a fit / Do not contact, move to <Link href="/leads?done=1">Done</Link> automatically.</p>}
    {error ? <p role="alert" className="notice">Leads could not be loaded. Refresh to retry.</p> : data?.length ? <>
      {!filters.done && <form id="bulk" action={bulkUpdate} className="panel space-y-3">
        <input type="hidden" name="return" value={returnPath} />
        <div className="actions"><SelectAll name="ids" /><span className="text-sm">{count} matching lead{count === 1 ? "" : "s"}</span></div>
        <div className="actions">
          <span className="text-sm font-semibold">With selected:</span>
          <BatchRunner label="Draft emails for selected" busyLabel="Drafting" name="ids" run={draftBatch} size={3} next={{ href: "/outreach?status=draft", label: "Review the drafts →" }}
            confirm="Write email drafts for {n} lead(s)? They are marked qualified; leads without an email or with an official website are skipped." />
          <button formAction={researchLeads} className="secondary" title="AI models search Google for each lead's own website">🔎 Deep research</button>
          <button name="action" value="qualified" className="secondary">Mark qualified</button>
          <button name="action" value="poor_fit" className="secondary">Not a fit</button>
          <button name="action" value="do_not_contact" className="secondary">Do not contact</button>
        </div>
        <div className="actions border-t border-slate-200 pt-3 dark:border-slate-800">
          <span className="text-sm font-semibold">Clear:</span>
          <ConfirmButton formAction={clearLeads} name="mode" value="selected" question="Remove the ticked leads from My leads? Leads you already emailed are kept.">Remove selected</ConfirmButton>
          <ConfirmButton formAction={clearLeads} name="mode" value="all" className="secondary"
            question={`Remove ALL ${count ?? 0} leads in this view? This cannot be undone. Leads you already emailed are kept.`}>Clear all {count ?? 0} in this view</ConfirmButton>
        </div>
      </form>}
      <div className="panel overflow-x-auto">
        <table className="lead-table w-full text-sm"><caption className="sr-only">Business leads</caption>
          <thead><tr><th><span className="sr-only">Select</span></th><th>Business</th><th>Location</th><th>Website</th><th>Status</th><th>How to reach</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{data.map((row) => <tr key={row.id}>
            <td>{isDone(row) ? <span className="text-xs" title={row.stage !== "prospect" ? "Already emailed or contacted" : "Finished"}>{row.stage !== "prospect" ? "✉ Done" : "Done"}</span>
              : row.website_verdict === "owned"
              ? <input type="checkbox" disabled className="h-5 w-5" title="Has a website — cannot be selected" aria-label={row.name + " has a website and cannot be selected"} />
              : <input type="checkbox" name="ids" value={row.id} form="bulk" defaultChecked={Boolean(filters.batch || filters.pick)} className="h-5 w-5 cursor-pointer" aria-label={"Select " + row.name} />}</td>
            <th scope="row"><Link href={"/leads/" + row.id + "?" + new URLSearchParams({ from: returnPath })}>{row.name}</Link></th>
            <td data-label="Location">{[row.city, row.region, row.country].filter(Boolean).join(", ")}</td>
            <td data-label="Verification"><span className={"badge " + (row.website_verdict === "no_website_found" ? "good" : ["ambiguous", "unreachable", "parked", "third_party_only"].includes(row.website_verdict) ? "warn" : "")}>
              {verdictLabels[row.website_verdict as keyof typeof verdictLabels]}</span></td>
            <td data-label="Status">{reviewLabels[row.review_status as keyof typeof reviewLabels]} · {stageLabels[row.stage as keyof typeof stageLabels]}</td>
            <td data-label="How to reach">{reachLabel(row)}</td>
            <td><div className="actions">
              <Link className="button small" href={"/leads/" + row.id + "?" + new URLSearchParams({ from: returnPath })}>Open</Link>
              <a className="button small secondary" href={"https://www.google.com/search?" + new URLSearchParams({ q: [row.name, row.city].filter(Boolean).join(" ") })}
                target="_blank" rel="noreferrer">Google ↗</a>
            </div></td>
          </tr>)}</tbody>
        </table>
      </div></> : <div className="panel space-y-3"><p>No leads match this view.</p><Link className="button" href="/discover">Find businesses on Discover</Link></div>}
    <nav aria-label="Lead pages" className="actions">
      {page > 1 && <Link className="button secondary" href={pageLink(page - 1)}>← Previous page</Link>}
      {(count ?? 0) > page * pageSize && page < 10000 && <Link className="button secondary" href={pageLink(page + 1)}>Next page →</Link>}
    </nav>
  </Shell>;
}
