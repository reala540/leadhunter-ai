import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "../../../lib/auth";
import { verdictLabels } from "../../../lib/verify";
import { Flash } from "../../flash";
import { day } from "../../labels";
import { Shell } from "../../shell";
import { cancelJob, retryJob } from "../../workflow";
import { Runner } from "./runner";

export const maxDuration = 60;

export default async function Job({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const id = z.uuid().safeParse((await params).id);
  if (!id.success) notFound();
  const flash = await searchParams;
  const [{ data: job, error: jobError }, { data: items, error: itemsError }] = await Promise.all([
    db.from("work_jobs").select("id,status,total,processed,failed,created_at,updated_at").eq("id", id.data).maybeSingle(),
    db.from("work_job_items").select("business_id,status,attempts,error,businesses(name,website_verdict)").eq("job_id", id.data).order("updated_at", { ascending: false }).limit(500),
  ]);
  if (jobError) return <Shell><p role="alert" className="notice">The job could not be loaded. Refresh to retry.</p></Shell>;
  if (!job) notFound();
  const active = ["queued", "running"].includes(job.status);
  return <Shell>
    <p><Link href="/jobs">← All jobs</Link></p>
    <h1>Verification job</h1>
    <Flash error={flash.error} notice={flash.notice} />
    <section className="panel space-y-3">
      <p>Started {day(job.created_at)} · status <strong>{job.status}</strong></p>
      <Runner key={job.id + ":" + (active ? "active" : job.status)} jobId={job.id} initial={{ status: job.status, processed: job.processed, failed: job.failed, total: job.total }} />
      <div className="flex flex-wrap gap-3">
        {active && <form action={cancelJob}><input type="hidden" name="id" value={job.id} /><button className="danger">Cancel job</button></form>}
        {job.failed > 0 && <form action={retryJob}><input type="hidden" name="id" value={job.id} /><button className="secondary">Retry failed leads</button></form>}
      </div>
      <p className="text-sm">Leads are verified one at a time while this page is open. If you close it, reopen the job to resume. Each lead is retried up to three times.</p>
    </section>
    {itemsError && <p role="alert" className="notice">Lead results could not be loaded. Refresh to retry.</p>}
    <div className="panel overflow-x-auto"><table className="w-full text-sm">
      <thead><tr><th>Lead</th><th>Item status</th><th>Verdict</th><th>Attempts</th><th>Error</th></tr></thead>
      <tbody>{(items ?? []).map((item) => {
        const business = item.businesses as unknown as { name: string; website_verdict: keyof typeof verdictLabels } | null;
        return <tr key={item.business_id}>
          <th scope="row"><Link href={"/leads/" + item.business_id}>{business?.name ?? item.business_id}</Link></th>
          <td>{item.status}</td><td>{business ? verdictLabels[business.website_verdict] : "—"}</td><td>{item.attempts}</td><td>{item.error ?? ""}</td>
        </tr>;
      })}</tbody></table></div>
  </Shell>;
}
