import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { prospectVerdicts } from "../../lib/verify";
import { money } from "../labels";
import { Shell } from "../shell";

export default async function Dashboard() {
  const db = await requireAdmin();
  const count = (query: PromiseLike<{ count: number | null; error: unknown }>) => query;
  const head = { count: "exact", head: true } as const;
  const [metrics, work, won] = await Promise.all([Promise.all([
    count(db.from("businesses").select("id", head)),
    count(db.from("businesses").select("id", head).in("website_status", ["unknown", "third_party_only"])),
    count(db.from("businesses").select("id", head).or("email.not.is.null,phone.not.is.null")),
    count(db.from("discovery_jobs").select("id", head)),
    count(db.from("businesses").select("id", head).in("website_verdict", prospectVerdicts)),
    count(db.from("businesses").select("id", head).eq("review_status", "qualified")),
    count(db.from("messages").select("id", head).eq("status", "sent")),
    count(db.from("messages").select("id", head).not("replied_at", "is", null)),
    count(db.from("businesses").select("id", head).in("stage", ["interested", "proposal"])),
    count(db.from("deals").select("id", head).eq("status", "won")),
  ]), Promise.all([
    db.from("businesses").select("id", head).eq("review_status", "new"),
    db.from("work_jobs").select("id", head).in("status", ["queued", "running"]),
    db.from("messages").select("id", head).eq("status", "draft"),
  ]), db.from("deals").select("amount_cents,currency", { count: "exact" }).eq("status", "won").limit(5000)]);
  const actions = [
    ["New leads to review", "/leads?review=new", work[0]],
    ["Verification jobs to resume", "/jobs", work[1]],
    ["Drafts to approve", "/outreach?status=draft", work[2]],
  ] as const;
  const labels = ["Discovered businesses", "Website needs review", "Leads with public contact data", "Completed imports",
    "Verified website prospects", "Qualified leads", "Emails sent", "Replies", "Interested prospects", "Websites sold"];
  const revenue = new Map<string, number>();
  for (const deal of won.data ?? []) revenue.set(deal.currency, (revenue.get(deal.currency) ?? 0) + deal.amount_cents);
  return <Shell>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1>Dashboard</h1>
      <Link className="primary-link" href="/discover">Discover businesses</Link>
    </div>
    <section aria-labelledby="next-actions" className="space-y-3">
      <h2 id="next-actions">Up next</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        {actions.map(([label, href, result]) => <Link key={href} className="panel action-card" href={href}>
          <span className="action-label">{label}</span>
          <span className="mt-2 block text-2xl font-semibold">{result.count ?? "Unavailable"}</span>
        </Link>)}
      </div>
    </section>
    <h2>Workspace overview</h2>
    {metrics.some(({ error }) => error) && <p role="alert" className="notice">Some metrics could not be loaded. Refresh to retry.</p>}
    <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
      {labels.map((label, index) => <div key={label} className="panel"><dt>{label}</dt>
        <dd className="mt-2 text-3xl font-semibold">{metrics[index].count ?? "Unavailable"}</dd></div>)}
      <div className="panel sm:col-span-2"><dt>Recorded revenue</dt>
        <dd className="mt-2 text-3xl font-semibold">{won.error ? "Unavailable" : revenue.size ? [...revenue].map(([currency, cents]) => money(cents, currency)).join(" · ") : "None yet"}</dd>{(won.count ?? 0) > (won.data?.length ?? 0) && <p className="text-sm">Partial total for {won.data?.length ?? 0} of {won.count} won deals.</p>}</div>
    </dl>
    <ol className="panel list-decimal space-y-1 pl-8">
      <li><Link href="/discover">Discover businesses</Link> from OpenStreetMap or a CSV.</li>
      <li><Link href="/jobs">Verify websites and contacts</Link> for new leads.</li>
      <li><Link href="/leads?verdict=prospects">Review likely prospects</Link> and mark the good ones qualified.</li>
      <li><Link href="/outreach">Draft, approve and send</Link> emails, then check for replies.</li>
      <li><Link href="/pipeline">Track deals</Link> and revenue.</li>
    </ol>
  </Shell>;
}
