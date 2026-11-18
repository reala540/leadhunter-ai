import Link from "next/link";
import { z } from "zod";
import { requireAdmin } from "../../lib/auth";
import { countryRules } from "../../lib/eligibility";
import { Submit } from "../discover/submit";
import { Flash } from "../flash";
import { day } from "../labels";
import { Shell } from "../shell";
import { approveMessage, cancelMessage, checkReplies, sendApproved, updateDraft } from "../workflow";

export const maxDuration = 60;
const sinceYesterday = () => new Date(Date.now() - 86_400_000).toISOString();
const statuses = ["draft", "approved", "sent", "failed", "cancelled"] as const;

export default async function Outreach({ searchParams }: { searchParams: Promise<{ message?: string; status?: string; error?: string; notice?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const selectedId = z.uuid().safeParse(params.message);
  const status = (statuses as readonly string[]).includes(params.status ?? "") ? params.status! : "";
  let list = db.from("messages").select("id,subject,to_email,status,generated_by,created_at,sent_at,replied_at,businesses(name)").order("created_at", { ascending: false }).limit(100);
  if (status) list = list.eq("status", status);
  const since = sinceYesterday();
  const [messages, selected, settings, sentToday] = await Promise.all([
    list,
    selectedId.success ? db.from("messages").select("id,business_id,subject,body,to_email,status,generated_by,eligibility,error,businesses(name,country)").eq("id", selectedId.data).maybeSingle() : null,
    db.from("owner_settings").select("daily_limit,gmail_address,sender_name,business_name,postal_address").maybeSingle(),
    db.from("messages").select("id", { count: "exact", head: true }).in("status", ["sending", "sent"]).gte("sent_at", since),
  ]);
  const message = selected?.data;
  const business = message?.businesses as unknown as { name: string; country: keyof typeof countryRules } | null;
  const eligibility = message?.eligibility as { blockers?: string[]; warnings?: string[]; checked_at?: string } | undefined;
  const limit = settings.data?.daily_limit ?? 20;
  return <Shell>
    <h1>Outreach</h1>
    <Flash error={params.error} notice={params.notice} />
    <section className="panel flex flex-wrap items-center gap-4">
      <p>Gmail: {settings.data?.gmail_address ? <strong>{settings.data.gmail_address}</strong> : <Link href="/settings">not connected</Link>} · {sentToday.count ?? 0}/{limit} sent in the last 24 hours</p>
      <form action={sendApproved}><Submit label="Send approved messages" pendingLabel="Sending…" /></form>
      <form action={checkReplies}><Submit label="Check for replies" pendingLabel="Checking…" /></form>
    </section>

    {message && <section className="panel space-y-4">
      <h2>{message.status === "draft" ? "Review draft" : "Message"} for <Link href={"/leads/" + message.business_id}>{business?.name}</Link></h2>
      <p>To {message.to_email} · {message.status} · {message.generated_by === "ai" ? "AI-assisted draft" : "Template draft"}</p>
      {message.error && <p role="alert" className="notice">Delivery error: {message.error}</p>}
      {message.status === "draft" ? <>
        <form action={updateDraft} className="grid gap-4">
          <input type="hidden" name="id" value={message.id} />
          <label>Subject<input name="subject" defaultValue={message.subject} maxLength={200} required /></label>
          <label>Message<textarea name="body" defaultValue={message.body} rows={12} maxLength={8000} required /></label>
          <p className="text-sm">Your name, business, postal address and an unsubscribe link are added automatically when the email is sent.</p>
          <button className="secondary">Save draft</button>
        </form>
        <form action={approveMessage} className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <input type="hidden" name="id" value={message.id} />
          {business && <p className="text-sm">{countryRules[business.country]}</p>}
          {business && ["CA", "AU"].includes(business.country) && <label className="flex-row items-start gap-2">
            <input type="checkbox" name="confirm_publication" />
            I confirm this address is conspicuously published by the business, no statement refuses unsolicited messages, and my offer is relevant to the business.
          </label>}
          <button>Approve for sending</button>
        </form>
      </> : <>
        <p><strong>{message.subject}</strong></p>
        <pre className="whitespace-pre-wrap font-sans">{message.body}</pre>
        {eligibility?.checked_at && <p className="text-sm">Eligibility checked {day(eligibility.checked_at)}.{eligibility.warnings?.length ? " Warnings: " + eligibility.warnings.join(" ") : ""}</p>}
      </>}
      {["draft", "approved"].includes(message.status) && <form action={cancelMessage}><input type="hidden" name="id" value={message.id} /><button className="danger">Cancel message</button></form>}
      {message.status === "approved" && <form action={sendApproved}><input type="hidden" name="id" value={message.id} /><Submit label="Send this message now" pendingLabel="Sending…" /></form>}
    </section>}

    <nav aria-label="Message status" className="flex flex-wrap gap-4">
      <Link href="/outreach">All</Link>{statuses.map((value) => <Link key={value} href={"/outreach?status=" + value}>{value[0].toUpperCase() + value.slice(1)}</Link>)}
    </nav>
    {messages.error ? <p role="alert" className="notice">Messages could not be loaded.</p> : messages.data.length ?
      <div className="panel overflow-x-auto"><table className="w-full text-sm">
        <thead><tr><th>Subject</th><th>Business</th><th>Recipient</th><th>Status</th><th>Sent</th><th>Reply</th></tr></thead>
        <tbody>{messages.data.map((row) => <tr key={row.id}>
          <th scope="row"><Link href={"/outreach?message=" + row.id}>{row.subject}</Link></th>
          <td>{(row.businesses as unknown as { name: string } | null)?.name}</td><td>{row.to_email}</td><td>{row.status}</td>
          <td>{row.sent_at ? day(row.sent_at) : "—"}</td><td>{row.replied_at ? day(row.replied_at) : "—"}</td>
        </tr>)}</tbody></table></div> : <p className="panel">No messages yet. Open a qualified lead and choose <strong>Draft an email</strong>.</p>}
  </Shell>;
}
