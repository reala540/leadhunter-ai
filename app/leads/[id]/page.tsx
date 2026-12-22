import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "../../../lib/auth";
import { evidenceScore, publicLink, websiteLabels } from "../../../lib/discovery";
import { countryRules } from "../../../lib/eligibility";
import { prospectVerdicts, verdictLabels } from "../../../lib/verify";
import { Submit } from "../../discover/submit";
import { Flash } from "../../flash";
import { contactStatusLabels, day, findingLabels, money, reviewLabels, stageLabels } from "../../labels";
import { Shell } from "../../shell";
import { Folded } from "../../components/folded";
import { type BusinessDetails, detailLabels } from "../../../lib/outreach";
import { ContactPanel } from "./contact-panel";
import { ConfirmButton } from "../../components/confirm-button";
import { addContact, clearLeads, createDeal, createDraft, googleCheckNow, quickReview, recordFinding, researchLeads, setContactStatus, updateDeal, updateLead, verifyNow } from "../../workflow";
import { groundingEnabled } from "../../../lib/search";

export const maxDuration = 60;

export default async function Lead({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; notice?: string; from?: string }> }) {
  const db = await requireAdmin();
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) notFound();
  const flash = await searchParams;
  const back = flash.from?.startsWith("/leads?") ? flash.from : "/leads";
  const [business, sources, checks, contacts, events, deals, messages, attempts, settings] = await Promise.all([
    db.from("businesses").select("*").eq("id", id.data).maybeSingle(),
    db.from("business_sources").select("id,source_url,source_id,evidence,collected_at,discovery_jobs(source_license)")
      .eq("business_id", id.data).order("collected_at", { ascending: false }).limit(100),
    db.from("verification_checks").select("id,kind,method,url,verdict,reasoning,checked_at").eq("business_id", id.data).order("checked_at", { ascending: false }).limit(50),
    db.from("business_contacts").select("id,kind,value,source,source_url,status,no_marketing_notice,observed_at").eq("business_id", id.data).order("kind").order("value"),
    db.from("lead_events").select("id,kind,detail,created_at").eq("business_id", id.data).order("created_at", { ascending: false }).limit(50),
    db.from("deals").select("id,title,amount_cents,currency,status,created_at").eq("business_id", id.data).order("created_at", { ascending: false }),
    db.from("messages").select("id,subject,status,to_email,created_at,sent_at,replied_at").eq("business_id", id.data).order("created_at", { ascending: false }),
    db.from("contact_attempts").select("id,channel,outcome,note,created_at").eq("business_id", id.data).order("created_at", { ascending: false }).limit(50),
    db.from("owner_settings").select("sender_name,business_name,offer").maybeSingle(),
  ]);
  if (business.error) return <Shell><p role="alert" className="notice">Could not load this lead. Refresh to retry.</p></Shell>;
  if (!business.data) notFound();

  const lead = business.data;
  // Whether any of this business's addresses is on the never-email list (unsubscribed, bounced...).
  const addresses = [...new Set([...(messages.data ?? []).map((message) => message.to_email),
    ...(contacts.data ?? []).filter((contact) => contact.kind === "email").map((contact) => contact.value)]
    .filter((value): value is string => Boolean(value)).map((value) => value.trim().toLowerCase()))];
  const blocked = addresses.length
    ? (await db.from("suppressions").select("email,reason,created_at").in("email", addresses)).data ?? [] : [];
  const website = lead.website ? publicLink(lead.website) : null;
  const verified = lead.verified_website ? publicLink(lead.verified_website) : null;
  const status = lead.website_status as keyof typeof websiteLabels;
  const verdict = lead.website_verdict as keyof typeof verdictLabels;
  const emails = (contacts.data ?? []).filter((contact) => contact.kind === "email" && contact.status !== "rejected");
  const findingKeys = Object.keys(findingLabels);
  const findings = (checks.data ?? []).filter((check) => check.kind === "manual" && findingKeys.includes(check.verdict));
  const latestFinding = findings[0];
  const research = (checks.data ?? []).find((check) => check.method === "deep_research");
  const researchQueued = Boolean(lead.research_requested_at && (!lead.research_at || lead.research_at < lead.research_requested_at));
  const googleResult = (checks.data ?? []).find((check) => ["web_search", "deep_research"].includes(check.method) && ["possible_website", "no_official_found"].includes(check.verdict));
  const pending = googleResult?.verdict === "possible_website" && googleResult.url && (!latestFinding || latestFinding.checked_at < googleResult.checked_at) ? googleResult : null;
  const googleQuery = [lead.name, lead.city].filter(Boolean).join(" ");
  const googleLink = "https://www.google.com/search?" + new URLSearchParams({ q: googleQuery });
  return <Shell>
    <p><Link href={back}>← {back === "/leads" ? "All leads" : "Back to results"}</Link></p>
    <h1>{lead.name}</h1>
    <Flash error={flash.error} notice={flash.notice} />
    {blocked.map((row) => <p key={row.email} role="status" className="notice">
      {row.reason === "unsubscribed" ? "🚫 Unsubscribed" : row.reason === "manual" ? "🚫 Blocked by you" : "⚠️ Address does not work (" + row.reason + ")"}
      {" on " + new Date(row.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}: {row.email} is never emailed again.</p>)}
    <div className="panel actions" aria-label="Lead actions">
      <a className="button secondary" href={googleLink} target="_blank" rel="noreferrer">Search on Google ↗</a>
      {!researchQueued && <form action={researchLeads}><button name="research" value={lead.id}>🔎 Deep research</button></form>}
      <a className="button secondary" href="#findings">Record what I found</a>
      {lead.review_status !== "qualified" && lead.review_status !== "do_not_contact" && <form action={quickReview}><input type="hidden" name="id" value={lead.id} />
        <button name="review_status" value="qualified">Mark qualified</button></form>}
      {emails.length > 0 && <a className="button" href="#outreach">Draft an email</a>}
      {lead.review_status !== "poor_fit" && <form action={quickReview}><input type="hidden" name="id" value={lead.id} />
        <button name="review_status" value="poor_fit" className="secondary">Not a fit</button></form>}
      {lead.review_status !== "do_not_contact" && <form action={quickReview}><input type="hidden" name="id" value={lead.id} />
        <button name="review_status" value="do_not_contact" className="danger">Do not contact</button></form>}
    </div>
    <p className="panel text-sm"><strong>Website:</strong> {latestFinding ? findingLabels[latestFinding.verdict as keyof typeof findingLabels] : research?.verdict === "official_website" ? "Has a website (deep research)" : verdictLabels[verdict]}
      {" · "}<strong>Status:</strong> {reviewLabels[lead.review_status as keyof typeof reviewLabels]}{" · "}<strong>Stage:</strong> {stageLabels[lead.stage as keyof typeof stageLabels]}</p>
    <ContactPanel business={lead.id} name={lead.name} contacts={contacts.data ?? []} attempts={attempts.data ?? []}
      doNotContact={lead.review_status === "do_not_contact"}
      facts={{ name: lead.name, city: lead.city, category: lead.category, verdict: lead.website_verdict, senderName: settings.data?.sender_name ?? "",
        senderBusiness: settings.data?.business_name ?? "", offer: settings.data?.offer ?? "" }} />
    <section className="panel space-y-3" aria-labelledby="findings">
      <h2 id="findings">Website research</h2>
      {latestFinding ? <p><span className={"badge " + (latestFinding.verdict === "official_website" ? "" : latestFinding.verdict === "no_official_found" ? "good" : "warn")}>
          {findingLabels[latestFinding.verdict as keyof typeof findingLabels]}</span>
        {latestFinding.url && <> · <a href={publicLink(latestFinding.url) ?? "#"} target="_blank" rel="noreferrer">{latestFinding.url}</a></>} · recorded {day(latestFinding.checked_at)}</p>
        : <p>No findings recorded yet.</p>}
      <div className="space-y-2 rounded border border-slate-200 p-3 dark:border-slate-800">
        <h3 className="font-semibold">🔎 Deep research</h3>
        {researchQueued ? <p className="text-sm">Queued — AI models are searching Google for this business&apos;s own website. Refresh in a few minutes.</p>
          : research ? <p className="text-sm"><span className={"badge " + (research.verdict === "official_website" ? "" : research.verdict === "no_official_found" ? "good" : "warn")}>
              {research.verdict === "official_website" ? "Has a website" : research.verdict === "no_official_found" ? "No official website found in this search" : "Possible website — you decide"}</span>
            {research.url && <> · <a href={publicLink(research.url) ?? "#"} target="_blank" rel="noreferrer">{research.url}</a></>} · {day(research.checked_at)}
            <span className="block">{research.reasoning}</span></p>
          : <p className="text-sm">Not researched yet. AI models look for this business&apos;s own website using the name, town, email and phone, open every site they find and confirm it.</p>}
        {!researchQueued && <form action={researchLeads}><button name="research" value={lead.id} className="secondary">{research ? "Research again" : "Run deep research"}</button></form>}
      </div>
      {latestFinding?.verdict === "official_website" && <p className="notice text-sm">Email outreach for the new-website offer is blocked for this lead. Record a new finding if this was a mistake.</p>}
      {pending && <div className="notice space-y-2 text-sm">
        <p><strong>Google found a possible website:</strong> <a href={publicLink(pending.url!) ?? "#"} target="_blank" rel="noreferrer">{pending.url}</a></p>
        <p>Open it and check the name, phone and address. Does it belong to {lead.name}?</p>
        <div className="flex flex-wrap gap-3">
          <form action={recordFinding}><input type="hidden" name="id" value={lead.id} /><input type="hidden" name="source" value="google_check" />
            <input type="hidden" name="url" value={pending.url!} /><button name="finding" value="official_website">Yes — mark Has an official website</button></form>
          <form action={recordFinding}><input type="hidden" name="id" value={lead.id} /><input type="hidden" name="source" value="google_check" />
            <input type="hidden" name="url" value={pending.url!} /><button name="finding" value="not_official" className="secondary">No — not this business</button></form>
        </div>
      </div>}
      <p><a href={googleLink} target="_blank" rel="noreferrer" className="button secondary">Search on Google for “{googleQuery}” ↗</a></p>
      {groundingEnabled() && <form action={googleCheckNow} className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="id" value={lead.id} />
        <Submit label="Run a Google check" pendingLabel="Searching Google…" />
        <span className="text-sm">Free Google search through Gemini. It shows a possible website for you to confirm; it never changes the lead by itself.</span>
      </form>}
      <form action={recordFinding} className="grid gap-3 sm:grid-cols-2">
        <input type="hidden" name="id" value={lead.id} /><input type="hidden" name="query" value={googleQuery} />
        <fieldset className="space-y-1 sm:col-span-2">
          <legend className="font-semibold">What did your search find?</legend>
          {(["official_website", "social_or_directory", "no_official_found"] as const).map((value) => <label key={value} className="flex-row items-center gap-2">
            <input type="radio" name="finding" value={value} required /> {value === "official_website" ? "An official website of this business" : findingLabels[value]}</label>)}
        </fieldset>
        <label>Official website link (if found)<input name="url" type="text" inputMode="url" placeholder="https://..." maxLength={2048} /></label>
        <label>Notes (optional)<input name="notes" maxLength={1000} placeholder="e.g. only a Facebook page and a Yelp listing" /></label>
        <div className="sm:col-span-2"><Submit label="Save finding" /></div>
      </form>
      {findings.length > 1 && <details className="text-sm"><summary>Earlier findings ({findings.length - 1})</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">{findings.slice(1).map((finding) => <li key={finding.id}>{day(finding.checked_at)} · {finding.reasoning}</li>)}</ul></details>}
    </section>
    {lead.website_verdict === "upgrade" && (() => {
      const upgrade = (checks.data ?? []).find((check) => check.verdict === "upgrade");
      const items: string[] = (upgrade?.reasoning ?? "").split("Improvements: ")[1]?.split(/(?<=\.)\s+/).filter(Boolean) ?? [];
      return <section className="panel space-y-2">
        <h2>Website upgrade lead</h2>
        <p className="text-sm">This business has a basic site on a free website builder{lead.verified_website ? <>: <a href={publicLink(lead.verified_website) ?? "#"} target="_blank" rel="noreferrer">{lead.verified_website}</a></> : null}.
          Emails to it offer an upgrade and mention these specific improvements — never “I couldn&apos;t find your website”.</p>
        {items.length ? <ul className="list-disc pl-5 text-sm">{items.map((item) => <li key={item}>{item}</li>)}</ul> : <p className="notice text-sm">No specific improvement is recorded, so no upgrade email can be drafted.</p>}
      </section>;
    })()}

    <section className="panel space-y-3" id="outreach">
      <h2>Outreach</h2>
      {lead.review_status !== "qualified" && <div className="notice actions text-sm"><span>Emails can only be approved for qualified leads.</span>
        <form action={quickReview}><input type="hidden" name="id" value={lead.id} /><button name="review_status" value="qualified" className="small">Mark qualified</button></form></div>}
      <details className="text-sm"><summary className="cursor-pointer">Email rules for this country</summary>
        <p className="mt-1">{countryRules[lead.country as keyof typeof countryRules]} The app checks these rules again when you approve a draft.</p></details>
      {emails.length ? <form action={createDraft} className="flex flex-wrap items-end gap-4">
        <input type="hidden" name="business" value={lead.id} />
        <label>Recipient<select name="email">{emails.map((contact) => <option key={contact.id} value={contact.value}>{contact.value}</option>)}</select></label>
        <Submit label="Draft an email" />
      </form> : <p>No usable email address. Verify the lead or add a published email first.</p>}
      {Boolean(messages.data?.length) && <ul className="list-disc space-y-1 pl-5">{messages.data!.map((message) => <li key={message.id}>
        <Link href={"/outreach?message=" + message.id}>{message.subject}</Link> · {message.status}{message.sent_at && <> · sent {day(message.sent_at)}</>}{message.replied_at && <> · replied {day(message.replied_at)}</>}
      </li>)}</ul>}
    </section>
    <section className="panel space-y-3">
      <h2>Deals</h2>
      {deals.data?.map((deal) => <div key={deal.id} className="flex flex-wrap items-center gap-3">
        <strong>{deal.title}</strong> {money(deal.amount_cents, deal.currency)} <span className="badge">{deal.status}</span>
        {deal.status === "open" && (["won", "lost"] as const).map((next) => <form key={next} action={updateDeal}>
          <input type="hidden" name="id" value={deal.id} /><input type="hidden" name="status" value={next} /><input type="hidden" name="return" value={"/leads/" + lead.id} />
          <button className="secondary">Mark {next}</button></form>)}
      </div>)}
      <form action={createDeal} className="flex flex-wrap items-end gap-4">
        <input type="hidden" name="business" value={lead.id} />
        <label>Deal<input name="title" required maxLength={200} defaultValue={"Website for " + lead.name} /></label>
        <label>Amount<input name="amount" type="number" min={0} step="0.01" required /></label>
        <label>Currency<select name="currency" defaultValue={{ US: "USD", GB: "GBP", CA: "CAD", AU: "AUD" }[lead.country as string] ?? "USD"}>
          <option>USD</option><option>GBP</option><option>CAD</option><option>AUD</option></select></label>
        <button className="secondary">Add deal</button>
      </form>
    </section>
    <details className="panel space-y-4">
      <summary className="font-semibold">More details (checks, contacts, notes and sources)</summary>
      <div className="mt-4 space-y-6">
        <form action={clearLeads} className="panel actions">
          <input type="hidden" name="ids" value={lead.id} /><input type="hidden" name="return" value="/leads" />
          <ConfirmButton question={`Remove ${lead.name} from My leads? Its notes, checks and drafts are deleted too. If you already emailed it, it is kept.`}>Remove this lead</ConfirmButton>
          <span className="text-sm">Deletes the lead and its drafts. Leads you already emailed are kept.</span>
        </form>
    <dl className="panel evidence-summary">
      <div><dt>Original listing</dt><dd>{websiteLabels[status]}</dd></div>
      <div><dt>Verification result</dt><dd>{verdictLabels[verdict]}</dd></div>
      <div><dt>Last checked</dt><dd>{lead.verified_at ? day(lead.verified_at) : "Awaiting verification"}</dd></div>
      <div><dt>Review status</dt><dd>{reviewLabels[lead.review_status as keyof typeof reviewLabels]}</dd></div>
    </dl>
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="panel space-y-3">
        <h2>Business record</h2>
        <p>{lead.category} · {[lead.address, lead.city, lead.region, lead.country].filter(Boolean).join(", ")}</p>
        {detailLabels(lead.details as BusinessDetails | null).length > 0 &&
          <p className="text-sm">From the map (used in emails): {detailLabels(lead.details as BusinessDetails | null).join(" · ")}</p>}
        <p>Discovered <time dateTime={lead.discovered_at}>{day(lead.discovered_at)}</time></p>
        <p>{lead.email && <>Listed email {lead.email}<br /></>}{lead.phone && <>Listed telephone {lead.phone}</>}</p>
        <p><strong>Evidence coverage {evidenceScore({ ...lead, website_status: status })}/4</strong> — address, telephone, email and a candidate website in the source record.</p>
        <p>Source website field: <strong>{websiteLabels[status]}</strong>{website && <> · <a href={website} rel="noreferrer">{website}</a></>}</p>
      </section>
      <section className="panel space-y-3">
        <h2>Website verification</h2>
        <p><span className={"badge " + (verdict === "no_website_found" ? "good" : ["ambiguous", "unreachable", "parked", "third_party_only"].includes(verdict) ? "warn" : "")}>{verdictLabels[verdict]}</span>
          {lead.verified_at && <> · checked {day(lead.verified_at)}</>}</p>
        {verified && <p>Website found: <a href={verified} rel="noreferrer">{verified}</a></p>}
        {prospectVerdicts.includes(verdict) && <p>Review the evidence before qualifying this prospect.</p>}
        <p className="actions"><a className="button small secondary" href={"https://www.google.com/maps/search/?" + new URLSearchParams({ api: "1", query: [lead.name, lead.address, lead.city, lead.region, lead.country].filter(Boolean).join(", ") })}
          target="_blank" rel="noreferrer">Google Maps ↗</a><a className="button small secondary" href={googleLink} target="_blank" rel="noreferrer">Search on Google ↗</a></p>
        <p className="text-sm">Open these to confirm the website, hours and reviews yourself, then record what you found under Website research.</p>
        <form action={verifyNow}><input type="hidden" name="id" value={lead.id} /><Submit label={lead.verified_at ? "Re-run verification" : "Verify website and contacts"} /></form>
        <p className="text-sm">Checks the listed link and likely domains for the business name. Each page is matched against the listed name, telephone, address and city. Robots.txt is respected and social platforms are not fetched.</p>
      </section>
    </div>
    <section className="panel space-y-4">
      <h2 id="review">Review</h2>
      <form action={updateLead} className="grid gap-4 sm:grid-cols-3">
        <input type="hidden" name="id" value={lead.id} /><input type="hidden" name="name" value={lead.name} />
        <label>Review status<select name="review_status" defaultValue={lead.review_status}>
          {Object.entries(reviewLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Pipeline stage<select name="stage" defaultValue={lead.stage}>
          {Object.entries(stageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Legal entity type<select name="entity_type" defaultValue={lead.entity_type}>
          <option value="unknown">Unknown</option><option value="corporate">Corporate (Ltd, PLC, LLP, Inc)</option><option value="sole_trader">Sole trader or partnership</option></select></label>
        <label className="sm:col-span-3">Notes<textarea name="notes" defaultValue={lead.notes} maxLength={4000} rows={3} /></label>
        <button>Save review</button>
      </form>
    </section>
    <section className="panel space-y-3">
      <h2 id="contacts">Public contacts</h2>
      {contacts.data?.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead><tr><th>Contact</th><th>Source</th><th>Status</th><th>Observed</th><th>Decision</th></tr></thead>
        <tbody>{contacts.data.map((contact) => {
          const link = contact.source_url ? publicLink(contact.source_url) : null;
          return <tr key={contact.id}>
            <th scope="row" className="break-all">{contact.kind === "email" ? "✉ " : contact.kind === "social" ? "💬 " : "☎ "}{contact.value}{contact.no_marketing_notice && <><br /><span className="badge warn">Site refuses unsolicited messages</span></>}</th>
            <td>{contact.source === "website" && link ? <a href={link} rel="noreferrer">Business website</a> : contact.source === "listing" ? "Source listing" : contact.source === "overture" ? "Overture Maps" : "Added manually"}</td>
            <td>{contactStatusLabels[contact.status as keyof typeof contactStatusLabels]}</td>
            <td>{day(contact.observed_at)}</td>
            <td className="flex gap-2">{(["confirmed", "rejected"] as const).filter((next) => next !== contact.status).map((next) =>
              <form key={next} action={setContactStatus}><input type="hidden" name="id" value={contact.id} /><input type="hidden" name="business" value={lead.id} />
                <input type="hidden" name="status" value={next} /><button className="secondary">{next === "confirmed" ? "Confirm" : "Reject"}</button></form>)}</td>
          </tr>;
        })}</tbody></table></div> : <p>No contacts recorded yet. Run verification to collect contacts from the listing and the business website.</p>}
      <form action={addContact} className="flex flex-wrap items-end gap-4">
        <input type="hidden" name="business" value={lead.id} />
        <label>Add a published email<input name="email" type="email" required maxLength={320} /></label>
        <label>Where it is published (URL)<input name="source_url" type="url" maxLength={500} /></label>
        <button className="secondary">Add contact</button>
      </form>
    </section>
    <section className="space-y-3">
      <h2 id="history">Verification history</h2>
      {checks.data?.length ? <Folded count={checks.data.length} label="checks" openUpTo={3}><div className="space-y-3">{checks.data.map((check) => {
        const link = check.url ? publicLink(check.url) : null;
        return <article key={check.id} className="panel space-y-1 break-words text-sm">
          <p><strong>{check.verdict.replaceAll("_", " ")}</strong> · {check.method.replaceAll("_", " ")} · {day(check.checked_at)}</p>
          {link && <p><a href={link} rel="noreferrer">{link}</a></p>}
          <p>{check.reasoning}</p>
        </article>;
      })}</div></Folded> : <p className="panel">No checks yet.</p>}
    </section>

    <section className="space-y-3">
      <h2>Activity</h2>
      {events.data?.length ? <Folded count={events.data.length} label="activity entries" openUpTo={5}><ul className="panel list-disc space-y-1 pl-8 text-sm">{events.data.map((event) => <li key={event.id}>
        {day(event.created_at)} · {event.kind} {Object.entries(event.detail as Record<string, unknown>).filter(([, value]) => value !== null && value !== "")
          .map(([key, value]) => key + ": " + String(value)).join(", ")}</li>)}</ul></Folded> : <p className="panel">No activity yet.</p>}
    </section>

    <section className="space-y-3">
      <h2 id="sources">Source evidence</h2>
      {sources.error && <p role="alert" className="notice">Source evidence could not be loaded. Refresh to retry.</p>}
      <Folded count={sources.data?.length ?? 0} label="sources" openUpTo={2}><div className="space-y-3">{sources.data?.map((source) => {
        const url = publicLink(source.source_url);
        const job = source.discovery_jobs as unknown as { source_license: string } | null;
        return <article key={source.id} className="panel space-y-2 break-words">
          <p>{url ? <a href={url} rel="noreferrer">{url}</a> : "Source URL unavailable"}</p>
          <p>Collected <time dateTime={source.collected_at}>{day(source.collected_at)}</time></p>
          {source.source_id && <p>Source record {source.source_id}</p>}
          {job && <p>Source license or permission · {job.source_license}</p>}
          <dl className="grid gap-2 sm:grid-cols-2">{Object.entries(source.evidence as Record<string, unknown>)
            .filter(([, value]) => typeof value === "string" && value.length)
            .map(([key, value]) => <div key={key}><dt className="font-semibold capitalize">{key.replaceAll("_", " ")}</dt><dd>{String(value)}</dd></div>)}</dl>
        </article>;
      })}</div></Folded>
    </section>
      </div>
    </details>
  </Shell>;
}
