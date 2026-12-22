import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { prospectVerdicts } from "../../lib/verify";
import { money } from "../labels";
import { Shell } from "../shell";
import { BackgroundWork } from "../components/background-work";
import { Autopilot } from "../components/autopilot";
import { Flash } from "../flash";

export default async function Dashboard({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const flash = await searchParams;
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
    count(db.from("suppressions").select("email", head).eq("reason", "unsubscribed")),
  ]), Promise.all([
    db.from("businesses").select("id", head).eq("review_status", "new"),
    db.from("work_jobs").select("id", head).in("status", ["queued", "running"]),
    db.from("messages").select("id", head).eq("status", "draft"),
  ]), db.from("deals").select("amount_cents,currency", { count: "exact" }).eq("status", "won").limit(5000)]);
  const labels = ["Discovered businesses", "Website needs review", "Leads with public contact data", "Completed imports",
    "Verified website prospects", "Qualified leads", "Emails sent", "Replies", "Interested prospects", "Websites sold"];
  const revenue = new Map<string, number>();
  for (const deal of won.data ?? []) revenue.set(deal.currency, (revenue.get(deal.currency) ?? 0) + deal.amount_cents);
  const n = (index: number) => metrics[index].count ?? 0;
  const steps = [
    { title: "1. Find businesses", text: "Search a city or state for businesses that need a website and save the ones you like.", href: "/discover", button: "Find businesses", stat: `${n(0).toLocaleString()} saved so far` },
    { title: "2. Check and qualify", text: "Open each lead, search Google to make sure it has no website, then mark it qualified.", href: "/leads?verdict=prospects&email=1", button: "Open my leads", stat: `${(work[0].count ?? 0).toLocaleString()} new to review · ${n(5).toLocaleString()} qualified` },
    { title: "3. Send emails", text: "Draft an email from a lead, read it, approve it and send it from your Gmail.", href: "/outreach?status=draft", button: "Go to emails", stat: `${(work[2].count ?? 0).toLocaleString()} drafts waiting · ${n(6).toLocaleString()} sent · ${n(7).toLocaleString()} replies${n(10) ? ` (${n(10).toLocaleString()} asked to unsubscribe)` : ""}` },
    { title: "4. Close deals", text: "When someone is interested, add a deal with your price and track it to Won.", href: "/pipeline", button: "Open deals", stat: `${n(8).toLocaleString()} interested · ${n(9).toLocaleString()} sold` },
  ];
  return <Shell>
    <h1>Home</h1>
    <Flash error={flash.error} notice={flash.notice} />
    <Autopilot db={db} />
    <BackgroundWork db={db} />
    {metrics.some(({ error }) => error) && <p role="alert" className="notice">Some numbers could not be loaded. Refresh to retry.</p>}
    <section aria-labelledby="steps" className="space-y-3">
      <h2 id="steps">How it works — four steps</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {steps.map((step) => <div key={step.title} className="panel space-y-2">
          <h3 className="font-semibold">{step.title}</h3>
          <p className="text-sm">{step.text}</p>
          <p className="text-sm font-semibold">{step.stat}</p>
          <Link className="button" href={step.href}>{step.button}</Link>
        </div>)}
      </div>
    </section>
    <section className="panel space-y-1 text-sm" aria-labelledby="automatic">
      <h2 id="automatic">Runs automatically — nothing to do</h2>
      <p>• New businesses are added every day, a few US states at a time, and each state is refreshed about once a month.</p>
      <p>• Every night, businesses are checked for a website of their own; ones that have one are removed from your list.</p>
      <p>• Your saved leads are checked the same way overnight.</p>
    </section>
    <details className="panel">
      <summary className="cursor-pointer font-semibold">All numbers</summary>
      <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {labels.map((label, index) => <div key={label}><dt className="text-sm">{label}</dt>
          <dd className="mt-1 text-2xl font-semibold">{metrics[index].count ?? "Unavailable"}</dd></div>)}
        <div className="sm:col-span-2"><dt className="text-sm">Recorded revenue</dt>
          <dd className="mt-1 text-2xl font-semibold">{won.error ? "Unavailable" : revenue.size ? [...revenue].map(([currency, cents]) => money(cents, currency)).join(" · ") : "None yet"}</dd></div>
      </dl>
    </details>
  </Shell>;
}
