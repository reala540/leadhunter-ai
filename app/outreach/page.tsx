import Link from "next/link";
import { z } from "zod";
import { requireAdmin } from "../../lib/auth";
import { countryRules } from "../../lib/eligibility";
import { closingLine, formatEmailBody } from "../../lib/outreach";
import { quotaText, sendingQuota } from "../../lib/quota";
import { Submit } from "../discover/submit";
import { Flash } from "../flash";
import { day } from "../labels";
import { Shell } from "../shell";
import { GmailStatus } from "../components/gmail-status";
import { ConfirmButton } from "../components/confirm-button";
import { approveMessage, cancelMessage, clearMessages, regenerateDraft, retryFailed, sendApproved, updateDraft } from "../workflow";
import { BatchRunner } from "../components/batch-runner";
import { ConfirmApprove } from "../components/confirm-approve";
import { SelectAll } from "../components/select-all";
import { Pager } from "../components/pager";
import { PersistentSelection } from "../components/persistent-selection";

export const maxDuration = 60;
// "Ready to send" is approved first emails (sent by Send, or automatically); "Follow-ups ready" is approved follow-ups,
// which go out automatically on their scheduled day. Both are "approved" in the database.
const statusLabels = { draft: "Drafts", approved: "Ready to send", followups: "Follow-ups ready", sent: "Sent", sending: "Sending", failed: "Failed", cancelled: "Cancelled" };
const rowLabels: Record<string, string> = { draft: "Draft", approved: "Ready to send", sent: "Sent", sending: "Sending", failed: "Failed", cancelled: "Cancelled" };
const tabs = ["draft", "approved", "followups", "sent", "sending", "failed", "cancelled"] as const;
const statuses = ["draft", "approved", "sent", "sending", "failed", "cancelled"] as const;

export default async function Outreach({ searchParams }: { searchParams: Promise<{ message?: string; status?: string; error?: string; notice?: string; page?: string }> }) {
  const db = await requireAdmin();
  const params = await searchParams;
  const selectedId = z.uuid().safeParse(params.message);
  const status = (tabs as readonly string[]).includes(params.status ?? "") ? params.status! : "";
  const requestedPage = Number(params.page);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 && requestedPage <= 10000 ? requestedPage : 1;
  const pageSize = 50;
  let list = db.from("messages").select("id,subject,to_email,status,generated_by,created_at,sent_at,replied_at,sequence_step,businesses(name)", { count: "exact" }).order("created_at", { ascending: false }).order("id").range((page - 1) * pageSize, page * pageSize - 1);
  if (status === "followups") list = list.eq("status", "approved").gt("sequence_step", 0);
  else if (status === "approved") list = list.eq("status", "approved").eq("sequence_step", 0);
  else if (status) list = list.eq("status", status);
  const [messages, selected, settings, quota, failed, statusRows, allDrafts, sentTotal, readyFirst, readyFollowUps] = await Promise.all([
    list,
    selectedId.success ? db.from("messages").select("id,business_id,subject,body,to_email,status,generated_by,eligibility,error,businesses(name,country,website_verdict)").eq("id", selectedId.data).maybeSingle() : null,
    db.from("owner_settings").select("daily_limit,auto_send,gmail_address,sender_name,business_name,postal_address,gmail_status,gmail_checked_at").maybeSingle(),
    sendingQuota(db),
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "failed"),
    // Counted by the database (one small request per status) instead of downloading every email's status.
    Promise.all(statuses.map((value) => db.from("messages").select("id", { count: "exact", head: true }).eq("status", value))),
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "draft"),
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "sent").not("gmail_thread_id", "is", null),
    // "Ready to send" splits into first emails (this page's Send button) and follow-ups (sent automatically on their day).
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "approved").eq("sequence_step", 0),
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "approved").gt("sequence_step", 0),
  ]);
  // Every draft (for "Approve all" / "Regenerate all") and every email ever sent (for "Check for replies": a reply can
  // come at any time, and a late one may still ask to stop). The database returns at most 1,000 rows per request, so the lists
  // are read in pages of 1,000 at the same time (up to 25,000 each); before, anything past 1,000 was left out.
  const pages = <T,>(total: number | null, page: (from: number, to: number) => PromiseLike<{ data: T[] | null }>) =>
    Promise.all(Array.from({ length: Math.ceil(Math.min(total ?? 0, 25_000) / 1000) }, (_, index) => page(index * 1000, index * 1000 + 999)))
      .then((results) => results.flatMap((result) => result.data ?? []));
  const [draftRows, sentRows] = await Promise.all([
    pages(allDrafts.count, (from, to) => db.from("messages").select("id,sequence_step,businesses(country)").eq("status", "draft")
      .order("created_at", { ascending: false }).order("id").range(from, to)),
    pages(sentTotal.count, (from, to) => db.from("messages").select("id").eq("status", "sent")
      .not("gmail_thread_id", "is", null).order("sent_at", { ascending: false }).order("id").range(from, to)),
  ]);
  const draftIds = [...new Set(draftRows.map((row) => row.id))];
  // Follow-up drafts keep the wording you approved: Regenerate leaves them out.
  const regenerateIds = draftRows.filter((row) => row.sequence_step === 0).map((row) => row.id);
  const replyIds = [...new Set(sentRows.map((row) => row.id))];
  // Drafts that need your confirmation before approving (UK: limited company; Canada/Australia: address published).
  const countryOf = (row: { businesses: unknown }) => (row.businesses as { country: string } | null)?.country ?? "";
  // Follow-up drafts too: they go through the same checks (before, they were left out, so "Approve all" ran without
  // the confirmation and every UK follow-up was refused).
  const ukDrafts = draftRows.filter((row) => countryOf(row) === "GB").length;
  const publishedDrafts = draftRows.filter((row) => ["CA", "AU"].includes(countryOf(row))).length;
  const statusCounts: Record<string, number> = {};
  statuses.forEach((value, index) => { statusCounts[value] = statusRows[index].count ?? 0; });
  statusCounts.approved = readyFirst.count ?? 0;
  statusCounts.followups = readyFollowUps.count ?? 0;
  const message = selected?.data;
  const business = message?.businesses as unknown as { name: string; country: keyof typeof countryRules; website_verdict?: string } | null;
  const eligibility = message?.eligibility as { blockers?: string[]; warnings?: string[]; checked_at?: string } | undefined;
  const limit = settings.data?.daily_limit ?? 50;
  return <Shell>
    <h1>Emails</h1>
    <Flash error={params.error} notice={params.notice} />
    <section className="panel space-y-3">
      <p className="flex flex-wrap items-center gap-2"><GmailStatus address={settings.data?.gmail_address ?? null} status={settings.data?.gmail_status ?? null}
        checkedAt={settings.data?.gmail_checked_at ?? null} compact />
        {settings.data?.gmail_address ? <strong>{settings.data.gmail_address}</strong> : <Link href="/settings">Connect Gmail in Settings</Link>}
        {settings.data?.gmail_status === "needs_reconnect" && <Link href="/settings">Reconnect in Settings</Link>}
        <span>· {quotaText(quota)}</span></p>
      <div className="actions">
      <BatchRunner label={`Send ${(readyFirst.count ?? 0).toLocaleString()} approved first email${readyFirst.count === 1 ? "" : "s"} (up to ${limit} a day)`} busyLabel="Sending" job="send" />
      {(failed.count ?? 0) > 0 && <form action={retryFailed}><button className="secondary">Retry {failed.count} failed email{failed.count === 1 ? "" : "s"}</button></form>}
      {/* A background task, 20 conversations per step: one big check went over Cloudflare's free-plan limit. */}
      <BatchRunner label="Check for replies" busyLabel="Checking replies" job="replies" ids={["inbox", ...replyIds]} size={20} className="secondary" />
      </div>
      {(readyFirst.count ?? 0) > 0 && <p className="text-sm">{settings.data?.auto_send
        ? <>Automatic sending is on: these go out by themselves every 15 minutes, up to {limit} a day, until none are left.</>
        : <>Automatic sending is off: press Send and keep this tab open, or <Link href="/settings">turn on automatic sending in Settings</Link> to send up to {limit} a day without the tab.</>}
        {quota.left === 0 && <> Today&apos;s limit is used up ({quotaText(quota)}); sending continues as slots free up over the next 24 hours.</>}</p>}
      {(readyFollowUps.count ?? 0) > 0 && <p className="text-sm">{readyFollowUps.count!.toLocaleString()} approved follow-up{readyFollowUps.count === 1 ? " is" : "s are"} not sent by this button:
        {" "}{readyFollowUps.count === 1 ? "it goes" : "they go"} out automatically on {readyFollowUps.count === 1 ? "its" : "their"} scheduled day, in the business&apos;s working hours. <Link href="/outreach?status=followups">See them</Link> · <Link href="/followups">Follow-ups calendar</Link></p>}
    </section>

    {selected?.error && <p role="alert" className="notice">The message could not be loaded. Refresh to retry.</p>}
    {message && <section className="panel space-y-4">
      <h2>{message.status === "draft" ? "Review draft" : "Message"} for <Link href={"/leads/" + message.business_id}>{business?.name}</Link></h2>
      <p>To {message.to_email} · {message.status} · {message.generated_by === "ai" ? "AI-assisted draft" : "Template draft"}</p>
      {message.status === "sending" && <p role="status" className="notice">This message is being sent or its final status is pending. Check Gmail Sent before starting another send to this recipient.</p>}
      {message.error && <p role="alert" className="notice">Delivery error: {message.error}</p>}
      {message.status === "draft" ? <>
        <form key={JSON.stringify([message.id, message.subject, message.body])} action={updateDraft} className="grid gap-4">
          <input type="hidden" name="id" value={message.id} />
          <label>Subject<input name="subject" defaultValue={message.subject} maxLength={200} required /></label>
          <label>Message<textarea name="body" defaultValue={message.body} rows={12} maxLength={8000} required /></label>
          <p className="text-sm">Added automatically when the email is sent (always, and you cannot remove it): your name, business (if set), postal address and the closing line “{closingLine(business?.website_verdict ?? "", message.id)}”, plus a clickable Unsubscribe link.</p>
          <button className="secondary">Save draft</button>
        </form>
        <form action={regenerateDraft} className="space-y-2">
          <input type="hidden" name="id" value={message.id} />
          <p className="text-sm">Regenerating replaces the subject and message, including any edits.</p>
          <Submit label="Regenerate draft" pendingLabel="Regenerating…" />
        </form>
        <details className="panel">
          <summary>Preview saved draft</summary>
          <p className="mt-3 font-semibold">{message.subject}</p>
          <p className="mt-2 whitespace-pre-wrap break-words">{formatEmailBody(message.body)}</p>
          <p className="mt-3 text-sm">{[settings.data?.sender_name, settings.data?.business_name, settings.data?.postal_address].filter(Boolean).join(" · ") || "Set your sender details in Settings."}</p>
          <p className="text-sm">{closingLine(business?.website_verdict ?? "", message.id)}</p>
          <p className="text-xs">Unsubscribe (link)</p>
        </details>
        <form action={approveMessage} className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
          <input type="hidden" name="id" value={message.id} />
          {business && <p className="text-sm">{countryRules[business.country]}</p>}
          {business && ["CA", "AU"].includes(business.country) && <label className="flex-row items-start gap-2">
            <input type="checkbox" name="confirm_publication" />
            I confirm this address is conspicuously published by the business, no statement refuses unsolicited messages, and my offer is relevant to the business.
          </label>}
          <Submit label="Approve saved draft" pendingLabel="Checking eligibility…" />
        </form>
      </> : <>
        <p><strong>{message.subject}</strong></p>
        <pre className="whitespace-pre-wrap font-sans">{formatEmailBody(message.body)}</pre>
        {eligibility?.checked_at && <p className="text-sm">Eligibility checked {day(eligibility.checked_at)}.{eligibility.warnings?.length ? " Warnings: " + eligibility.warnings.join(" ") : ""}</p>}
      </>}
      {["draft", "approved"].includes(message.status) && <form action={cancelMessage}><input type="hidden" name="id" value={message.id} /><button className="danger">Cancel message</button></form>}
      {message.status === "approved" && <form action={sendApproved}><input type="hidden" name="id" value={message.id} /><Submit label="Send this message now" pendingLabel="Sending…" /></form>}
    </section>}

    <nav aria-label="Message status" className="flex flex-wrap gap-4">
      <Link href="/outreach" aria-current={!status ? "page" : undefined}>All</Link>{tabs.map((value) => <Link key={value} aria-current={status === value ? "page" : undefined} href={"/outreach?status=" + value}>{statusLabels[value]} ({statusCounts[value] ?? 0})</Link>)}
    </nav>
    {messages.error ? <p role="alert" className="notice">Messages could not be loaded.</p> : messages.data.length ?
      <form className="panel overflow-x-auto">
      {messages.data.some((row) => !["sent", "sending"].includes(row.status)) && <div className="mb-3 space-y-2 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="actions"><SelectAll key={"all:" + status + ":" + page} name="msgs" />
          <PersistentSelection key={status + ":" + page} name="msgs" storageKey={"outreach:" + status} />
          {messages.data.some((row) => row.status === "draft") && <BatchRunner label="Approve selected drafts" busyLabel="Approving" name="msgs" job="approve" size={4} />}
          {draftIds.length > 0 && !ukDrafts && !publishedDrafts && <BatchRunner label={`✓ Approve all ${draftIds.length} draft${draftIds.length === 1 ? "" : "s"}`} busyLabel="Approving" ids={draftIds} job="approve" size={4} />}
        </div>
        {draftIds.length > 0 && (ukDrafts > 0 || publishedDrafts > 0) && <ConfirmApprove ids={draftIds} uk={ukDrafts} published={publishedDrafts} />}
        <div className="actions">
          {messages.data.some((row) => row.status === "draft") && <BatchRunner label="↻ Regenerate selected" busyLabel="Regenerating" name="msgs" job="regenerate" size={3} className="secondary" />}
          {regenerateIds.length > 0 && <BatchRunner label={`↻ Regenerate all ${regenerateIds.length} draft${regenerateIds.length === 1 ? "" : "s"}`} busyLabel="Regenerating" ids={regenerateIds} job="regenerate" size={3} className="secondary" />}</div>
        <div className="actions">
          <span className="text-sm font-semibold">Clear:</span>
          <ConfirmButton formAction={clearMessages} name="mode" value="selected" question="Delete the ticked emails? Sent emails are always kept.">Delete selected</ConfirmButton>
          <ConfirmButton formAction={clearMessages} name="mode" value="drafts" className="secondary" question="Delete ALL drafts? This cannot be undone.">Clear all drafts</ConfirmButton>
          <ConfirmButton formAction={clearMessages} name="mode" value="closed" className="secondary" question="Delete all cancelled and failed emails?">Clear cancelled &amp; failed</ConfirmButton>
        </div>
        <p className="text-sm">Tip: open a draft to read or edit it before approving. Sent emails are never deleted — they are your record of who was contacted.</p>
      </div>}
      <p className="mb-3 text-sm">Showing {(page - 1) * pageSize + 1}–{(page - 1) * pageSize + messages.data.length} of {messages.count ?? "an unknown number of"} messages.</p><table className="w-full text-sm">
        <thead><tr><th><span className="sr-only">Select</span></th><th>Subject</th><th>Business</th><th>Recipient</th><th>Status</th><th>Sent</th><th>Reply</th><th><span className="sr-only">Open</span></th></tr></thead>
        <tbody>{messages.data.map((row) => <tr key={row.id}>
          <td>{!["sent", "sending"].includes(row.status) && <input type="checkbox" name="msgs" value={row.id} className="h-5 w-5 cursor-pointer" aria-label={"Select " + row.subject} />}</td>
          <th scope="row"><Link href={"/outreach?message=" + row.id}>{row.subject}</Link>
            {row.sequence_step > 0 && <span className="badge ml-1" title="Sent automatically at its scheduled time once approved (see Follow-ups)">Follow-up {row.sequence_step}</span>}</th>
          <td>{(row.businesses as unknown as { name: string } | null)?.name}</td><td>{row.to_email}</td>
          <td>{row.status === "approved" && row.sequence_step > 0 ? "Follow-up ready" : rowLabels[row.status] ?? row.status}</td>
          <td>{row.sent_at ? day(row.sent_at) : "—"}</td><td>{row.replied_at ? day(row.replied_at) : "—"}</td>
          <td><Link className="button small" href={"/outreach?message=" + row.id}>Open</Link></td>
        </tr>)}</tbody></table></form> : <p className="panel">{status || page > 1 ? "No messages on this page." : <>No messages yet. Open a qualified lead and choose <strong>Draft an email</strong>.</>}</p>}
    {!messages.error && <Pager label="Message pages" page={page} last={Math.min(10000, Math.max(page, Math.ceil((messages.count ?? 0) / pageSize)))}
      href={(number) => "/outreach?" + new URLSearchParams({ status, page: String(number) })} />}
  </Shell>;
}
