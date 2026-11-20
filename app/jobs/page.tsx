import Link from "next/link";
import { requireAdmin } from "../../lib/auth";
import { Submit } from "../discover/submit";
import { Flash } from "../flash";
import { day } from "../labels";
import { Shell } from "../shell";
import { verifyUnchecked } from "../workflow";

export default async function Jobs({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const flash = await searchParams;
  const [{ data, error }, unchecked] = await Promise.all([
    db.from("work_jobs").select("id,kind,status,total,processed,failed,created_at").order("created_at", { ascending: false }).limit(50),
    db.from("businesses").select("id", { count: "exact", head: true }).eq("website_verdict", "unchecked"),
  ]);
  return <Shell>
    <h1>Verification jobs</h1>
    <Flash error={flash.error} notice={flash.notice} />
    <form action={verifyUnchecked} className="panel flex flex-wrap items-end gap-4">
      <p className="w-full">{unchecked.error ? "Could not load the unchecked lead count." :
        `${unchecked.count ?? 0} unchecked leads.`}</p>
      <p className="w-full text-sm">Keep the job page open while checks run. You can reopen it to resume.</p>
      <label>Leads to verify<input name="limit" type="number" min={1} max={500} defaultValue={100} /></label>
      <Submit label="Verify unchecked leads" />
    </form>
    {error ? <p role="alert" className="notice">Jobs could not be loaded.</p> : data.length ?
      <div className="panel overflow-x-auto"><p className="mb-3 text-sm">Showing the latest {data.length} jobs.</p><table className="w-full text-sm">
        <thead><tr><th>Started</th><th>Status</th><th>Progress</th><th>Failed</th></tr></thead>
        <tbody>{data.map((job) => <tr key={job.id}>
          <th scope="row"><Link className={["queued", "running"].includes(job.status) ? "button small" : "button small secondary"} href={"/jobs/" + job.id}>{["queued", "running"].includes(job.status) ? "Resume" : "Open"}</Link> {day(job.created_at)}</th>
          <td>{job.status}</td><td>{job.processed}/{job.total}</td><td>{job.failed}</td>
        </tr>)}</tbody></table></div> : <p className="panel">No jobs yet. Select leads on the <Link href="/leads">Leads</Link> page or verify all unchecked leads above.</p>}
  </Shell>;
}
