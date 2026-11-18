import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { Shell } from "../shell";

export default async function Dashboard() {
  const db = await requireAdmin();
  const counts = await Promise.all([
    db.from("businesses").select("id", { count: "exact", head: true }),
    db.from("businesses").select("id", { count: "exact", head: true }).in("website_status", ["unknown","third_party_only"]),
    db.from("businesses").select("id", { count: "exact", head: true }).or("email.not.is.null,phone.not.is.null"),
    db.from("discovery_jobs").select("id", { count: "exact", head: true }),
  ]);
  const labels = ["Discovered businesses", "Website needs review", "Leads with public contact data", "Completed imports"];
  return <Shell>
    <h1>Dashboard</h1>
    {counts.some(({ error }) => error) && <p role="alert" className="notice">Some metrics could not be loaded. Refresh to retry.</p>}
    <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {labels.map((label, index) => <div key={label} className="panel"><dt>{label}</dt>
        <dd className="mt-2 text-3xl font-semibold">{counts[index].count ?? "Unavailable"}</dd></div>)}
    </dl>
    <Link href="/discover">Import business records</Link>
  </Shell>;
}
