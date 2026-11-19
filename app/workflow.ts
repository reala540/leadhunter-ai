"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "../lib/auth";
import { appUrl } from "../lib/config";
import { decrypt } from "../lib/crypto";
import { checkEligibility } from "../lib/eligibility";
import { accessToken, sendEmail, threadState } from "../lib/gmail";
import { resolvesPublicly, safeFetchPage } from "../lib/net";
import { complianceFooter, generateDraft } from "../lib/outreach";
import { braveSearch, searchConfigured } from "../lib/search";
import { notify, sendTelegram } from "../lib/telegram";
import { resolveFilters } from "../lib/locations";
import { applyStoredFilters, loadDatasets, loadLocationIndex, placeColumns, placesToLeadRecords, type Place } from "../lib/stored";
import { verdictLabels, verifyBusiness, type LeadFacts, type VerificationResult } from "../lib/verify";
import { adminId } from "../lib/env";

type Db = Awaited<ReturnType<typeof requireAdmin>>;
const owner = () => adminId();
const uuid = z.uuid();
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const go = (path: string, message: string, kind: "error" | "notice" = "notice"): never =>
  redirect(path + (path.includes("?") ? "&" : "?") + kind + "=" + encodeURIComponent(message.slice(0, 300)));
const safeReturn = (value: string, fallback: string) => /^\/(leads|outreach|pipeline|jobs|settings|dashboard)(\/[\w-]*)*(\?[\w=&%.-]*)?$/.test(value) ? value : fallback;

const reviewStatuses = ["new", "reviewing", "qualified", "poor_fit", "do_not_contact"] as const;
const stages = ["prospect", "contacted", "replied", "interested", "proposal", "won", "lost"] as const;

// ---------- Lead review ----------

export async function updateLead(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  const parsed = z.object({
    review_status: z.enum(reviewStatuses), stage: z.enum(stages),
    entity_type: z.enum(["unknown", "corporate", "sole_trader"]), notes: z.string().max(4000),
  }).safeParse({ review_status: field(form, "review_status"), stage: field(form, "stage"), entity_type: field(form, "entity_type"), notes: String(form.get("notes") ?? "") });
  if (!parsed.success) return go("/leads/" + id.data, "Choose valid review values.", "error");
  const { error } = await db.from("businesses").update(parsed.data).eq("id", id.data);
  if (error) return go("/leads/" + id.data, "Could not save the review.", "error");
  if (parsed.data.stage === "won") void notify(`🎉 Lead marked as won: ${field(form, "name") || id.data}`);
  revalidatePath("/leads/" + id.data);
  return go("/leads/" + id.data, "Review saved.");
}

export async function bulkUpdate(form: FormData) {
  const db = await requireAdmin(true);
  const ids = form.getAll("ids").map(String).filter((value) => uuid.safeParse(value).success).slice(0, 500);
  const action = field(form, "action");
  const back = safeReturn(field(form, "return"), "/leads");
  if (!ids.length) return go(back, "Select at least one lead.", "error");
  if (action === "verify") return createVerifyJob(db, ids);
  if (!(reviewStatuses as readonly string[]).includes(action)) return go(back, "Choose a bulk action.", "error");
  const { error } = await db.from("businesses").update({ review_status: action }).in("id", ids);
  if (error) return go(back, "Could not update the selected leads.", "error");
  return go(back, `Updated ${ids.length} lead${ids.length === 1 ? "" : "s"}.`);
}

export async function setContactStatus(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const lead = uuid.safeParse(field(form, "business"));
  const status = z.enum(["confirmed", "rejected", "source_listed"]).safeParse(field(form, "status"));
  if (!id.success || !lead.success || !status.success) return go("/leads", "Invalid contact update.", "error");
  const { data, error } = await db.from("business_contacts").update({ status: status.data }).eq("id", id.data).select("kind,value").maybeSingle();
  if (error || !data) return go("/leads/" + lead.data, "Could not update the contact.", "error");
  await db.from("verification_checks").insert({ owner_id: owner(), business_id: lead.data, kind: "manual", method: "manual",
    url: null, verdict: "contact_" + status.data, reasoning: `${data.kind} ${data.value} marked ${status.data} by the administrator.`, signals: {} });
  return go("/leads/" + lead.data, "Contact updated.");
}

export async function addContact(form: FormData) {
  const db = await requireAdmin(true);
  const lead = uuid.safeParse(field(form, "business"));
  const email = z.email().max(320).safeParse(field(form, "email").toLowerCase());
  const sourceUrl = field(form, "source_url");
  if (!lead.success) return go("/leads", "Invalid lead.", "error");
  if (!email.success) return go("/leads/" + lead.data, "Enter a valid email address.", "error");
  const source = z.url({ protocol: /^https?$/ }).safeParse(sourceUrl);
  const { error } = await db.from("business_contacts").upsert({ owner_id: owner(), business_id: lead.data, kind: "email", value: email.data,
    source: "manual", source_url: source.success ? source.data : null, status: "confirmed" }, { onConflict: "owner_id,business_id,kind,value" });
  if (error) return go("/leads/" + lead.data, "Could not add the contact.", "error");
  return go("/leads/" + lead.data, "Contact added and marked confirmed.");
}

// ---------- Verification ----------

async function leadFacts(db: Db, id: string): Promise<LeadFacts | null> {
  const { data } = await db.from("businesses").select("name,country,city,address,website,website_status,email,phone").eq("id", id).maybeSingle();
  return data as LeadFacts | null;
}

async function storeVerification(db: Db, id: string, result: VerificationResult) {
  if (result.checks.length) {
    const { error } = await db.from("verification_checks").insert(result.checks.map((check) => ({ ...check, owner_id: owner(), business_id: id,
      reasoning: check.reasoning.slice(0, 2000), verdict: check.verdict.slice(0, 40) })));
    if (error) throw new Error("Could not store verification checks");
  }
  const { data: existing } = await db.from("business_contacts").select("kind,value,status").eq("business_id", id);
  const locked = new Set((existing ?? []).filter((row) => ["confirmed", "rejected"].includes(row.status)).map((row) => row.kind + ":" + row.value));
  const contacts = result.contacts.filter((contact) => !locked.has(contact.kind + ":" + contact.value));
  if (contacts.length) {
    const { error } = await db.from("business_contacts").upsert(contacts.map((contact) => ({ ...contact, owner_id: owner(), business_id: id,
      observed_at: new Date().toISOString() })), { onConflict: "owner_id,business_id,kind,value" });
    if (error) throw new Error("Could not store contacts");
  }
  const { error } = await db.from("businesses").update({ website_verdict: result.verdict, verified_website: result.website,
    verified_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error("Could not store the verdict");
}

async function verifyOne(db: Db, id: string) {
  const facts = await leadFacts(db, id);
  if (!facts) throw new Error("Lead not found");
  const result = await verifyBusiness(facts, {
    fetchPage: safeFetchPage, resolves: resolvesPublicly,
    search: searchConfigured() ? (query, country) => braveSearch(query, country) : undefined,
    deadline: Date.now() + 40_000,
  });
  await storeVerification(db, id, result);
  return result;
}

export async function verifyNow(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  let result: VerificationResult;
  try {
    result = await verifyOne(db, id.data);
  } catch (error) {
    console.error(JSON.stringify({ event: "verify_failed", message: error instanceof Error ? error.message : "unknown" }));
    return go("/leads/" + id.data, "Verification failed. Please retry.", "error");
  }
  return go("/leads/" + id.data, "Verification complete: " + verdictLabels[result.verdict] + ".");
}

async function createVerifyJob(db: Db, ids: string[]): Promise<never> {
  const { data: job, error } = await db.from("work_jobs").insert({ owner_id: owner(), kind: "verify", total: ids.length, status: "queued" })
    .select("id").single();
  if (error || !job) return go("/leads", "Could not create the verification job.", "error");
  const { error: itemError } = await db.from("work_job_items").insert(ids.map((business_id) => ({ job_id: job.id, owner_id: owner(), business_id })));
  if (itemError) return go("/leads", "Could not queue the selected leads.", "error");
  return redirect("/jobs/" + job.id);
}

export async function verifyUnchecked(form: FormData) {
  const db = await requireAdmin(true);
  const limit = Math.min(Math.max(Number(field(form, "limit")) || 100, 1), 500);
  const { data, error } = await db.from("businesses").select("id").eq("website_verdict", "unchecked")
    .not("review_status", "in", "(poor_fit,do_not_contact)").order("discovered_at", { ascending: false }).limit(limit);
  if (error) return go("/jobs", "Could not load unchecked leads.", "error");
  if (!data.length) return go("/jobs", "Every lead has already been verified.");
  return createVerifyJob(db, data.map((row) => row.id));
}

export interface JobProgress { status: string; processed: number; failed: number; total: number; last?: string }

export async function runJobStep(jobId: string): Promise<JobProgress> {
  const db = await requireAdmin(true);
  if (!uuid.safeParse(jobId).success) throw new Error("Invalid job");
  const { data: job, error: jobError } = await db.from("work_jobs").select("status,processed,failed,total").eq("id", jobId).maybeSingle();
  if (jobError) throw new Error("Could not load verification job");
  if (!job || ["completed", "cancelled"].includes(job.status)) return job ?? { status: "missing", processed: 0, failed: 0, total: 0 };
  const { data: item, error: itemError } = await db.from("work_job_items").select("business_id,attempts").eq("job_id", jobId).eq("status", "pending")
    .lt("attempts", 3).order("updated_at").limit(1).maybeSingle();
  if (itemError) throw new Error("Could not load verification queue");
  const counts = async () => {
    const [done, failed] = await Promise.all([
      db.from("work_job_items").select("business_id", { count: "exact", head: true }).eq("job_id", jobId).eq("status", "done"),
      db.from("work_job_items").select("business_id", { count: "exact", head: true }).eq("job_id", jobId).eq("status", "failed"),
    ]);
    if (done.error || failed.error || done.count === null || failed.count === null) throw new Error("Could not count verification results");
    return { processed: done.count, failed: failed.count };
  };
  if (!item) {
    const totals = await counts();
    if (totals.processed + totals.failed !== job.total) throw new Error("Verification items are still unresolved");
    const { data: finished, error } = await db.from("work_jobs")
      .update({ status: "completed", ...totals, updated_at: new Date().toISOString() })
      .eq("id", jobId).in("status", ["queued", "running"]).select("status").maybeSingle();
    if (error) throw new Error("Could not save verification completion");
    if (!finished) return { status: "stopped", total: job.total, ...totals };
    const { count } = await db.from("businesses").select("id", { count: "exact", head: true })
      .in("website_verdict", ["no_website_found", "third_party_only", "unreachable", "parked"]);
    void notify(`✅ Verification finished: ${totals.processed} checked, ${totals.failed} failed. ${count ?? 0} leads currently need a website.`);
    return { status: "completed", total: job.total, ...totals };
  }
  const attempts = item.attempts + 1;
  await db.from("work_job_items").update({ attempts, updated_at: new Date().toISOString() }).eq("job_id", jobId).eq("business_id", item.business_id);
  if (job.status === "queued") await db.from("work_jobs").update({ status: "running" }).eq("id", jobId);
  let last: string;
  try {
    const result = await verifyOne(db, item.business_id);
    await db.from("work_job_items").update({ status: "done", error: null }).eq("job_id", jobId).eq("business_id", item.business_id);
    last = verdictLabels[result.verdict];
  } catch (error) {
    const message = (error instanceof Error ? error.message : "Verification failed").slice(0, 300);
    await db.from("work_job_items").update({ status: attempts >= 3 ? "failed" : "pending", error: message })
      .eq("job_id", jobId).eq("business_id", item.business_id);
    last = "Error: " + message;
  }
  const totals = await counts();
  await db.from("work_jobs").update({ ...totals, updated_at: new Date().toISOString() }).eq("id", jobId);
  return { status: "running", total: job.total, ...totals, last };
}

export async function cancelJob(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/jobs", "Invalid job.", "error");
  await db.from("work_jobs").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", id.data).in("status", ["queued", "running"]);
  return go("/jobs/" + id.data, "Job cancelled. Completed results are kept.");
}

export async function retryJob(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/jobs", "Invalid job.", "error");
  await db.from("work_job_items").update({ status: "pending", attempts: 0, error: null }).eq("job_id", id.data).eq("status", "failed");
  await db.from("work_jobs").update({ status: "running", updated_at: new Date().toISOString() }).eq("id", id.data);
  return redirect("/jobs/" + id.data);
}

// ---------- Outreach ----------

async function senderSettings(db: Db) {
  const { data } = await db.from("owner_settings").select("sender_name,business_name,postal_address,offer,daily_limit,gmail_address,gmail_token").maybeSingle();
  return data ?? { sender_name: "", business_name: "", postal_address: "", offer: "", daily_limit: 20, gmail_address: null, gmail_token: null };
}

async function eligibilityFor(db: Db, businessId: string, email: string, confirmedPublication: boolean) {
  const [business, contact, suppression, settings] = await Promise.all([
    db.from("businesses").select("country,review_status,website_verdict,entity_type").eq("id", businessId).single(),
    db.from("business_contacts").select("status,source,no_marketing_notice").eq("business_id", businessId).eq("kind", "email").eq("value", email).maybeSingle(),
    db.from("suppressions").select("email").eq("email", email).maybeSingle(),
    senderSettings(db),
  ]);
  if (!business.data) throw new Error("Lead not found");
  return checkEligibility({
    country: business.data.country, reviewStatus: business.data.review_status, websiteVerdict: business.data.website_verdict,
    entityType: business.data.entity_type,
    contact: contact.data ? { status: contact.data.status, source: contact.data.source, noMarketingNotice: contact.data.no_marketing_notice } : null,
    suppressed: Boolean(suppression.data), confirmedPublication,
    sender: { senderName: settings.sender_name, businessName: settings.business_name, postalAddress: settings.postal_address },
  });
}

async function draftForLead(db: Db, businessId: string, regenerate = false) {
  const [{ data: lead }, settings] = await Promise.all([
    db.from("businesses").select("name,city,category,website_verdict,verified_website,website,verified_at").eq("id", businessId).single(),
    senderSettings(db),
  ]);
  if (!lead) return null;
  return generateDraft({
    name: lead.name, city: lead.city, category: lead.category, verdict: lead.website_verdict, website: lead.verified_website,
    listedWebsite: lead.website, checkedAt: lead.verified_at, senderName: settings.sender_name, senderBusiness: settings.business_name, offer: settings.offer,
  }, undefined, regenerate);
}

export async function createDraft(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "business"));
  const email = z.email().safeParse(field(form, "email").toLowerCase());
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  if (!email.success) return go("/leads/" + id.data, "Choose a recorded email address first.", "error");
  const draft = await draftForLead(db, id.data);
  if (!draft) return go("/leads", "Lead not found.", "error");
  const { data, error } = await db.from("messages").insert({ owner_id: owner(), business_id: id.data, to_email: email.data,
    subject: draft.subject, body: draft.body, generated_by: draft.generatedBy }).select("id").single();
  if (error || !data) return go("/leads/" + id.data, "Could not save the draft.", "error");
  return go("/outreach?message=" + data.id, draft.generatedBy === "ai" ? "AI draft created. Review it before approving." : "Draft created from the template. Review it before approving.");
}

export async function regenerateDraft(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/outreach", "Invalid message.", "error");
  const back = "/outreach?message=" + id.data;
  const { data: message, error: readError } = await db.from("messages")
    .select("business_id,status").eq("id", id.data).maybeSingle();
  if (readError) return go(back, "Could not load the draft.", "error");
  if (message?.status !== "draft") return go(back, "Only drafts can be regenerated.", "error");

  const draft = await draftForLead(db, message.business_id, true);
  if (!draft) return go(back, "Could not load the lead for this draft.", "error");
  const { data: saved, error } = await db.from("messages")
    .update({ subject: draft.subject, body: draft.body, generated_by: draft.generatedBy })
    .eq("id", id.data).eq("status", "draft").select("id").maybeSingle();
  if (error) return go(back, "Could not save the regenerated draft.", "error");
  if (!saved) return go(back, "Only drafts can be regenerated.", "error");
  return go(back, draft.generatedBy === "ai" ? "Draft regenerated. Review it before approving." :
    "Draft regenerated from the template. With the same lead and settings, the template may produce the same wording.");
}

export async function updateDraft(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const draft = z.object({ subject: z.string().min(1).max(200), body: z.string().min(1).max(8000) })
    .safeParse({ subject: field(form, "subject"), body: String(form.get("body") ?? "").trim() });
  if (!id.success || !draft.success) return go("/outreach", "Enter a subject and message body.", "error");
  const { error } = await db.from("messages").update(draft.data).eq("id", id.data).eq("status", "draft");
  if (error) return go("/outreach?message=" + id.data, "Only drafts can be edited.", "error");
  return go("/outreach?message=" + id.data, "Draft saved.");
}

export async function approveMessage(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/outreach", "Invalid message.", "error");
  const { data: message } = await db.from("messages").select("business_id,to_email,status").eq("id", id.data).single();
  if (!message || message.status !== "draft") return go("/outreach", "Only drafts can be approved.", "error");
  const eligibility = await eligibilityFor(db, message.business_id, message.to_email, form.get("confirm_publication") === "on");
  if (!eligibility.eligible) return go("/outreach?message=" + id.data, "Not eligible: " + eligibility.blockers.join(" "), "error");
  const { error } = await db.from("messages").update({ status: "approved", eligibility: { ...eligibility, checked_at: new Date().toISOString() } })
    .eq("id", id.data).eq("status", "draft");
  if (error) return go("/outreach?message=" + id.data, "Could not approve the message.", "error");
  return go("/outreach", "Message approved. It can now be sent.");
}

export async function cancelMessage(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/outreach", "Invalid message.", "error");
  await db.from("messages").update({ status: "cancelled" }).eq("id", id.data).in("status", ["draft", "approved"]);
  return go("/outreach", "Message cancelled.");
}

async function deliver(db: Db, id: string, settings: Awaited<ReturnType<typeof senderSettings>>, token: string) {
  const { data: claimed, error } = await db.rpc("claim_message", { message_id: id });
  if (error || !claimed?.length) return error?.message ?? "Could not claim the message";
  const message = claimed[0] as { to_email: string; subject: string; body: string; unsubscribe_token: string };
  const unsubscribeUrl = appUrl() + "/api/unsubscribe?token=" + message.unsubscribe_token;
  let sent: Awaited<ReturnType<typeof sendEmail>>;
  try {
    sent = await sendEmail(token, {
      from: settings.gmail_address!, fromName: settings.sender_name + (settings.business_name ? " — " + settings.business_name : ""),
      to: message.to_email, subject: message.subject, unsubscribeUrl,
      body: message.body + complianceFooter({ senderName: settings.sender_name, businessName: settings.business_name, postalAddress: settings.postal_address }, unsubscribeUrl),
    });
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message : "Delivery failed";
    const { error: recordError } = await db.rpc("finish_message", { message_id: id, delivered: false, gmail_message: null, gmail_thread: null, failure: reason });
    return recordError ? "Gmail reported a failure and its status could not be saved. Check the message before sending again." : reason;
  }
  const { error: recordError } = await db.rpc("finish_message", {
    message_id: id, delivered: true, gmail_message: sent.id, gmail_thread: sent.threadId, failure: null,
  });
  return recordError ? "Gmail accepted a message, but its sent status could not be saved. Check Gmail Sent before sending again." : null;
}

async function gmailSession(db: Db) {
  const settings = await senderSettings(db);
  if (!settings.gmail_token || !settings.gmail_address) return go("/outreach", "Connect Gmail in Settings before sending.", "error");
  try {
    return { settings, token: await accessToken(decrypt(settings.gmail_token)) };
  } catch {
    return go("/outreach", "Gmail authorization expired. Reconnect Gmail in Settings.", "error");
  }
}

export async function sendApproved(form: FormData) {
  const db = await requireAdmin(true);
  const single = uuid.safeParse(field(form, "id"));
  const { settings, token } = await gmailSession(db);
  let query = db.from("messages").select("id").eq("status", "approved").order("approved_at").limit(10);
  if (single.success) query = query.eq("id", single.data);
  const { data } = await query;
  if (!data?.length) return go("/outreach", "There are no approved messages to send.");
  let sent = 0;
  const failures: string[] = [];
  for (const { id } of data) {
    const failure = await deliver(db, id, settings, token);
    if (failure) {
      failures.push(failure);
      if (/limit/i.test(failure)) break;
    } else sent++;
  }
  if (sent) void notify(`📤 Sent ${sent} approved email${sent === 1 ? "" : "s"}.`);
  return go("/outreach", `Sent ${sent} message${sent === 1 ? "" : "s"}.` + (failures.length ? " Issues: " + [...new Set(failures)].join("; ") : ""), failures.length && !sent ? "error" : "notice");
}

export async function checkReplies() {
  const db = await requireAdmin(true);
  const { settings, token } = await gmailSession(db);
  const since = new Date(Date.now() - 45 * 86_400_000).toISOString();
  const { data } = await db.from("messages").select("id,to_email,gmail_thread_id,businesses(name)").eq("status", "sent")
    .is("replied_at", null).gte("sent_at", since).not("gmail_thread_id", "is", null).limit(50);
  let replies = 0;
  let bounces = 0;
  for (const message of data ?? []) {
    try {
      const state = await threadState(token, message.gmail_thread_id!, settings.gmail_address!);
      if (state === "replied") {
        await db.rpc("record_reply", { message_id: message.id });
        replies++;
        const name = (message.businesses as unknown as { name: string } | null)?.name ?? message.to_email;
        void notify(`💬 Reply received from ${name}. Open LeadHunter to follow up.`);
      } else if (state === "bounced") {
        await db.from("suppressions").upsert({ owner_id: owner(), email: message.to_email, reason: "bounced" }, { onConflict: "owner_id,email", ignoreDuplicates: true });
        bounces++;
      }
    } catch {
      // Skip threads that cannot be read; they are retried on the next check.
    }
  }
  return go("/outreach", `Checked ${data?.length ?? 0} conversations: ${replies} new repl${replies === 1 ? "y" : "ies"}, ${bounces} bounce${bounces === 1 ? "" : "s"} suppressed.`);
}

// ---------- Settings ----------

export async function saveSettings(form: FormData) {
  const db = await requireAdmin(true);
  const parsed = z.object({
    sender_name: z.string().max(120), business_name: z.string().max(160), postal_address: z.string().max(400),
    offer: z.string().max(1000), daily_limit: z.number().int().min(1).max(200),
  }).safeParse({ sender_name: field(form, "sender_name"), business_name: field(form, "business_name"), postal_address: field(form, "postal_address"),
    offer: field(form, "offer"), daily_limit: Number(field(form, "daily_limit")) });
  if (!parsed.success) return go("/settings", "Check the settings values. The daily limit must be 1–200.", "error");
  const { error } = await db.from("owner_settings").upsert({ owner_id: owner(), ...parsed.data, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) return go("/settings", "Could not save settings.", "error");
  return go("/settings", "Settings saved.");
}

export async function disconnectGmail() {
  const db = await requireAdmin(true);
  await db.from("owner_settings").update({ gmail_address: null, gmail_token: null }).eq("owner_id", owner());
  return go("/settings", "Gmail disconnected. You can also revoke access at myaccount.google.com/permissions.");
}

export async function testTelegram() {
  await requireAdmin(true);
  const result = await sendTelegram("👋 LeadHunter AI test notification.");
  return go("/settings", result.ok ? "Telegram test message sent. Check your Telegram." : result.reason, result.ok ? "notice" : "error");
}

export async function addSuppression(form: FormData) {
  const db = await requireAdmin(true);
  const email = z.email().safeParse(field(form, "email").toLowerCase());
  if (!email.success) return go("/settings", "Enter a valid email.", "error");
  await db.from("suppressions").upsert({ owner_id: owner(), email: email.data, reason: "manual" }, { onConflict: "owner_id,email", ignoreDuplicates: true });
  return go("/settings", "Address suppressed.");
}

export async function removeSuppression(form: FormData) {
  const db = await requireAdmin(true);
  const email = field(form, "email").toLowerCase();
  await db.from("suppressions").delete().eq("email", email).eq("reason", "manual");
  return go("/settings", "Manual suppression removed. Unsubscribes and bounces cannot be removed.");
}

// ---------- Deals ----------

export async function createDeal(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "business"));
  const parsed = z.object({ title: z.string().min(1).max(200), amount: z.number().min(0).max(1_000_000), currency: z.enum(["USD", "GBP", "CAD", "AUD"]) })
    .safeParse({ title: field(form, "title"), amount: Number(field(form, "amount")), currency: field(form, "currency") });
  if (!id.success) return go("/pipeline", "Invalid lead.", "error");
  if (!parsed.success) return go("/leads/" + id.data, "Enter a deal title, amount and currency.", "error");
  const { error } = await db.from("deals").insert({ owner_id: owner(), business_id: id.data, title: parsed.data.title,
    amount_cents: Math.round(parsed.data.amount * 100), currency: parsed.data.currency });
  if (error) return go("/leads/" + id.data, "Could not create the deal.", "error");
  await db.from("businesses").update({ stage: "proposal" }).eq("id", id.data).in("stage", ["prospect", "contacted", "replied", "interested"]);
  return go("/leads/" + id.data, "Deal created and lead moved to proposal.");
}

export async function updateDeal(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const status = z.enum(["open", "won", "lost"]).safeParse(field(form, "status"));
  const back = safeReturn(field(form, "return"), "/pipeline");
  if (!id.success || !status.success) return go(back, "Invalid deal update.", "error");
  const { data, error } = await db.from("deals").update({ status: status.data }).eq("id", id.data).select("business_id,title,amount_cents,currency").single();
  if (error || !data) return go(back, "Could not update the deal.", "error");
  if (status.data !== "open") {
    await db.from("businesses").update({ stage: status.data }).eq("id", data.business_id);
    if (status.data === "won") void notify(`🏆 Deal won: ${data.title} — ${(data.amount_cents / 100).toFixed(2)} ${data.currency}`);
  }
  return go(back, "Deal updated.");
}

// ---------- Stored discovery ----------

export async function saveStoredPlaces(form: FormData) {
  const db = await requireAdmin(true);
  const back = /^\/discover(\?[\w=&%.:+-]*)?$/.test(field(form, "return")) ? field(form, "return") : "/discover";
  let ids = form.getAll("ids").map(String).filter((value) => uuid.safeParse(value).success).slice(0, 200);
  if (field(form, "mode") === "all") {
    const { filters, coverage } = resolveFilters(Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)])), await loadLocationIndex(db));
    if (coverage !== "covered") return go(back, "There is no indexed data for this location.", "error");
    const { data, error } = await applyStoredFilters(db.from("active_places").select("id"), filters).order("name").order("id").limit(200);
    if (error) return go(back, "Could not load the matching businesses.", "error");
    ids = data.map((row) => row.id);
  }
  if (!ids.length) return go(back, "Select at least one business to save.", "error");
  const [{ data: places, error }, datasets] = await Promise.all([
    db.from("active_places").select(placeColumns).in("id", ids),
    loadDatasets(db),
  ]);
  if (error || !places?.length) return go(back, "The selected businesses are no longer in the active dataset. Refresh and try again.", "error");
  const datasetMap = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  let imported = 0;
  let duplicates = 0;
  let skipped = 0;
  const identities: string[] = [];
  const groups = new Map<string, Place[]>();
  for (const place of places as unknown as Place[]) groups.set(place.dataset_id, [...(groups.get(place.dataset_id) ?? []), place]);
  for (const [datasetId, group] of groups) {
    const dataset = datasetMap.get(datasetId);
    if (!dataset) continue;
    const result = placesToLeadRecords(group, datasetMap);
    skipped += result.invalid;
    if (!result.records.length) continue;
    const license = `${dataset.attribution} — ${dataset.license}` + (dataset.source_timestamp ? ` (data as of ${dataset.source_timestamp.slice(0, 10)})` : "");
    const { data: jobId, error: saveError } = await db.rpc("import_stored_businesses", {
      records: result.records, total_scanned: result.scanned, invalid_rows: result.invalid, excluded_rows: result.excluded,
      source_license: license.slice(0, 200), provider_name: dataset.source,
    });
    if (saveError) {
      console.error(JSON.stringify({ event: "stored_save_failed", code: saveError.code }));
      return go(back, "Could not save the selected businesses. Please retry.", "error");
    }
    const { data: job } = await db.from("discovery_jobs").select("imported,deduplicated").eq("id", jobId).single();
    imported += job?.imported ?? 0;
    duplicates += job?.deduplicated ?? 0;
    identities.push(...result.records.map((record) => record.identity));
  }
  if (form.get("verify") === "on" && identities.length) {
    const { data: saved } = await db.from("businesses").select("id").in("identity", identities).eq("website_verdict", "unchecked");
    if (saved?.length) return createVerifyJob(db, saved.map((row) => row.id));
  }
  return go(back, `Saved ${imported} new lead${imported === 1 ? "" : "s"}` + (duplicates ? `; ${duplicates} were already saved` : "") +
    (skipped ? `; ${skipped} skipped (missing location or name)` : "") + ".");
}

export async function saveAccuracyReview(form: FormData) {
  const db = await requireAdmin(true);
  const city = field(form, "city");
  const back = "/discover/accuracy" + (/^[\w:.-]{1,80}$/.test(city) ? "?city=" + encodeURIComponent(city) : "");
  const parsed = z.object({
    identity: z.string().regex(/^[a-f0-9]{64}$/), place_name: z.string().min(1).max(300), app_status: z.string().min(1).max(40),
    answer: z.enum(["has_website", "social_only", "no_website", "closed", "unsure"]),
  }).safeParse({ identity: field(form, "identity"), place_name: field(form, "name"), app_status: field(form, "app_status"), answer: field(form, "answer") });
  if (!parsed.success) return go(back, "Invalid review.", "error");
  const { error } = await db.from("accuracy_reviews").upsert({ owner_id: owner(), ...parsed.data, reviewed_at: new Date().toISOString() },
    { onConflict: "owner_id,identity" });
  if (error) return go(back, "Could not save the review.", "error");
  return go(back, "Saved: " + parsed.data.place_name + ".");
}
