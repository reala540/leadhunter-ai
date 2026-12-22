import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { Flash } from "../flash";
import { day, money, stageLabels } from "../labels";
import { Shell } from "../shell";
import { clearDeals, updateDeal } from "../workflow";
import { ConfirmButton } from "../components/confirm-button";
import { SelectAll } from "../components/select-all";
import { Folded, tally } from "../components/folded";

export default async function Pipeline({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const flash = await searchParams;
  const active = ["contacted", "replied", "interested", "proposal", "won"] as const;
  const [leads, deals, counts] = await Promise.all([
    db.from("businesses").select("id,name,city,country,stage,updated_at").in("stage", active).order("updated_at", { ascending: false }).limit(300),
    db.from("deals").select("id,title,amount_cents,currency,status,created_at,closed_at,business_id,businesses(name)").order("created_at", { ascending: false }).limit(200),
    Promise.all(Object.keys(stageLabels).map((stage) => db.from("businesses").select("id", { count: "exact", head: true }).eq("stage", stage))),
  ]);
  // Replies that asked not to be emailed again (the lead is marked Do not contact).
  const unsubscribed = await db.from("businesses").select("id", { count: "exact", head: true }).eq("stage", "replied").eq("review_status", "do_not_contact");
  return <Shell>
    <h1>Deals</h1>
    <Flash error={flash.error} notice={flash.notice} />
    <dl className="grid gap-3 sm:grid-cols-4 lg:grid-cols-7">
      {Object.entries(stageLabels).map(([stage, label], index) => <div key={stage} className="panel"><dt className="text-sm">{label}</dt>
        <dd className="text-2xl font-semibold">{counts[index].count ?? "Unavailable"}</dd>
        {stage === "replied" && (unsubscribed.count ?? 0) > 0 && <dd className="text-xs">{unsubscribed.count} asked to unsubscribe</dd>}</div>)}
    </dl>
    {leads.error && <p role="alert" className="notice">Pipeline leads could not be loaded. Refresh to retry.</p>}
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
      {active.map((stage) => <section key={stage} className="panel space-y-2">
        <h2>{stageLabels[stage]}</h2>
        <Link className="button small secondary" href={"/leads?stage=" + stage}>View all {stageLabels[stage].toLowerCase()} leads</Link>
        {(() => {
          const inStage = (leads.data ?? []).filter((lead) => lead.stage === stage).slice(0, 30);
          return <Folded count={inStage.length} label={inStage.length === 1 ? "lead" : "leads"} openUpTo={5}
            detail={(counts[Object.keys(stageLabels).indexOf(stage)].count ?? 0) > inStage.length
              ? `the latest of ${counts[Object.keys(stageLabels).indexOf(stage)].count}` : undefined}>
            <div className="space-y-2">{inStage.map((lead) =>
              <p key={lead.id} className="text-sm"><Link href={"/leads/" + lead.id}>{lead.name}</Link><br />{lead.city}, {lead.country}</p>)}</div>
          </Folded>;
        })()}
      </section>)}
    </div>
    <section className="space-y-3">
      <h2>Deals</h2>
      {deals.error ? <p role="alert" className="notice">Deals could not be loaded. Refresh to retry.</p> : deals.data?.length ? <div className="panel overflow-x-auto">
        <Folded count={deals.data.length} label={deals.data.length === 1 ? "deal" : "deals"} openUpTo={10} detail={tally(deals.data.map((deal) => deal.status))}>
        <form id="deals-form" className="actions mb-3">
          <SelectAll name="deals" />
          <span className="text-sm font-semibold">Clear:</span>
          <ConfirmButton formAction={clearDeals} name="mode" value="selected" question="Delete the ticked deals? This cannot be undone.">Delete selected</ConfirmButton>
          <ConfirmButton formAction={clearDeals} name="mode" value="lost" className="secondary" question="Delete all lost deals?">Clear lost deals</ConfirmButton>
        </form>
        <table className="w-full text-sm">
        <thead><tr><th><span className="sr-only">Select</span></th><th>Deal</th><th>Business</th><th>Amount</th><th>Status</th><th>Created</th><th>Closed</th><th>Update</th></tr></thead>
        <tbody>{deals.data.map((deal) => <tr key={deal.id}>
          <td><input type="checkbox" name="deals" value={deal.id} form="deals-form" className="h-5 w-5 cursor-pointer" aria-label={"Select " + deal.title} /></td>
          <th scope="row">{deal.title}</th>
          <td><Link href={"/leads/" + deal.business_id}>{(deal.businesses as unknown as { name: string } | null)?.name}</Link></td>
          <td>{money(deal.amount_cents, deal.currency)}</td><td>{deal.status}</td><td>{day(deal.created_at)}</td><td>{day(deal.closed_at)}</td>
          <td className="flex gap-2">{(["open", "won", "lost"] as const).filter((next) => next !== deal.status).map((next) => <form key={next} action={updateDeal}>
            <input type="hidden" name="id" value={deal.id} /><input type="hidden" name="status" value={next} /><input type="hidden" name="return" value="/pipeline" />
            <button className="secondary">{next === "open" ? "Reopen" : "Mark " + next}</button></form>)}</td>
        </tr>)}</tbody></table></Folded></div> : <p className="panel">No deals yet. Add a deal from a lead&apos;s page once a prospect is interested.</p>}
    </section>
  </Shell>;
}
