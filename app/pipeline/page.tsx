import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { Flash } from "../flash";
import { day, money, stageLabels } from "../labels";
import { Shell } from "../shell";
import { updateDeal } from "../workflow";

export default async function Pipeline({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const flash = await searchParams;
  const active = ["contacted", "replied", "interested", "proposal", "won"] as const;
  const [leads, deals, counts] = await Promise.all([
    db.from("businesses").select("id,name,city,country,stage,updated_at").in("stage", active).order("updated_at", { ascending: false }).limit(300),
    db.from("deals").select("id,title,amount_cents,currency,status,created_at,closed_at,business_id,businesses(name)").order("created_at", { ascending: false }).limit(200),
    Promise.all(Object.keys(stageLabels).map((stage) => db.from("businesses").select("id", { count: "exact", head: true }).eq("stage", stage))),
  ]);
  return <Shell>
    <h1>Sales pipeline</h1>
    <Flash error={flash.error} notice={flash.notice} />
    <dl className="grid gap-3 sm:grid-cols-4 lg:grid-cols-7">
      {Object.entries(stageLabels).map(([stage, label], index) => <div key={stage} className="panel"><dt className="text-sm">{label}</dt>
        <dd className="text-2xl font-semibold">{counts[index].count ?? "Unavailable"}</dd></div>)}
    </dl>
    {leads.error && <p role="alert" className="notice">Pipeline leads could not be loaded. Refresh to retry.</p>}
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
      {active.map((stage) => <section key={stage} className="panel space-y-2">
        <h2>{stageLabels[stage]}</h2>
        <Link className="button small secondary" href={"/leads?stage=" + stage}>View all {stageLabels[stage].toLowerCase()} leads</Link>
        {(leads.data ?? []).filter((lead) => lead.stage === stage).slice(0, 30).map((lead) =>
          <p key={lead.id} className="text-sm"><Link href={"/leads/" + lead.id}>{lead.name}</Link><br />{lead.city}, {lead.country}</p>)}
      </section>)}
    </div>
    <section className="space-y-3">
      <h2>Deals</h2>
      {deals.error ? <p role="alert" className="notice">Deals could not be loaded. Refresh to retry.</p> : deals.data?.length ? <div className="panel overflow-x-auto"><table className="w-full text-sm">
        <thead><tr><th>Deal</th><th>Business</th><th>Amount</th><th>Status</th><th>Created</th><th>Closed</th><th>Update</th></tr></thead>
        <tbody>{deals.data.map((deal) => <tr key={deal.id}>
          <th scope="row">{deal.title}</th>
          <td><Link href={"/leads/" + deal.business_id}>{(deal.businesses as unknown as { name: string } | null)?.name}</Link></td>
          <td>{money(deal.amount_cents, deal.currency)}</td><td>{deal.status}</td><td>{day(deal.created_at)}</td><td>{day(deal.closed_at)}</td>
          <td className="flex gap-2">{(["open", "won", "lost"] as const).filter((next) => next !== deal.status).map((next) => <form key={next} action={updateDeal}>
            <input type="hidden" name="id" value={deal.id} /><input type="hidden" name="status" value={next} /><input type="hidden" name="return" value="/pipeline" />
            <button className="secondary">{next === "open" ? "Reopen" : "Mark " + next}</button></form>)}</td>
        </tr>)}</tbody></table></div> : <p className="panel">No deals yet. Add a deal from a lead&apos;s page once a prospect is interested.</p>}
    </section>
  </Shell>;
}
