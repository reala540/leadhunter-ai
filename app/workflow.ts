"use server";

import { findingLabels } from "./labels";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import { z } from "zod";
import { requireAdmin } from "../lib/auth";
import { decrypt, encrypt } from "../lib/crypto";
import { checkEligibility } from "../lib/eligibility";
import { accessTokenWithExpiry, inboxUnsubscribes, threadStates, tokenProblem } from "../lib/gmail";
import { sendFirstEmail, settleStuck, type SendSteps, type Stuck } from "../lib/sending";
import { resolvesPublicly, safeFetchPage } from "../lib/net";
import { generateDraft } from "../lib/outreach";
import { cleanUrl, googleSearch, groundingEnabled, searchConfigured, secondOpinion, secondOpinionConfigured, webSearch } from "../lib/search";
import { notify, sendTelegram } from "../lib/telegram";
import { resolveFilters } from "../lib/locations";
import { applyLeadFilters, batchIds as batchLeadIds, parseLeadFilters } from "../lib/lead-filters";
import { applyStoredFilters, placesView, orderStored, loadDatasets, loadLocationIndex, placeColumns, placesToLeadRecords, type Place } from "../lib/stored";
import { isHostedSite, isThirdPartyHost, verdictLabels, verifyBusiness, type LeadFacts, type VerificationResult } from "../lib/verify";
import { adminId } from "../lib/env";
import { startResearchRun } from "../lib/research";
import { defaultDailyLimit, maxDailyLimit, unsubscribeCheckDue } from "../lib/quota";
import subdivisionZones from "../data/subdivision_zones.json";
import { schedulerKeyHash } from "../lib/scheduler";

type Db = Awaited<ReturnType<typeof requireAdmin>>;
const owner = () => adminId();
const uuid = z.uuid();
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const go = (path: string, message: string, kind: "error" | "notice" = "notice"): never =>
  redirect(path + (path.includes("?") ? "&" : "?") + kind + "=" + encodeURIComponent(message.slice(0, 300)));
const safeReturn = (value: string, fallback: string) => /^\/(leads|outreach|pipeline|jobs|settings|dashboard|followups)(\/[\w-]*)*(\?[\w=&%.+-]*)?$/.test(value) ? value : fallback;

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
  if (parsed.data.stage === "won") await notify(`🎉 Lead marked as won: ${field(form, "name") || id.data}`);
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
  // Finished leads (already emailed or contacted) are never changed in bulk.
  const { data: updated, error } = await db.from("businesses").update({ review_status: action }).in("id", ids).eq("stage", "prospect").select("id");
  if (error) return go(back, "Could not update the selected leads.", "error");
  const changed = updated?.length ?? 0;
  return go(back, `Updated ${changed} lead${changed === 1 ? "" : "s"}.` + (changed < ids.length ? ` ${ids.length - changed} already emailed were left unchanged.` : "") +
    (["poor_fit", "do_not_contact"].includes(action) ? " They moved to Done." : ""));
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
  const { data } = await db.from("businesses").select("name,country,city,address,website,website_status,email,phone,identity,verified_website,category").eq("id", id).maybeSingle();
  if (!data) return null;
  const { data: catalogue } = await db.from("active_places")
    .select("web_url,overture_websites,overture_socials").eq("identity", data.identity).limit(1).maybeSingle();
  const hostedProfiles = ((catalogue?.overture_socials ?? []) as string[]).filter((url) => {
    try { return isHostedSite(new URL(url).hostname); } catch { return false; }
  });
  return { ...data, websiteCandidates: [catalogue?.web_url, data.verified_website,
    ...(catalogue?.overture_websites ?? []), ...hostedProfiles].filter((url): url is string => typeof url === "string") };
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

// Google searches use the free Gemini allowance; keep well inside it.
const searchesPerDay = () => Math.max(0, Number(process.env.GOOGLE_CHECKS_PER_DAY) || 300);
async function searchAllowed(db: Db) {
  if (!searchConfigured()) return false;
  const { count } = await db.from("verification_checks").select("id", { count: "exact", head: true })
    .eq("method", "web_search").gte("checked_at", new Date(Date.now() - 86_400_000).toISOString());
  return (count ?? 0) < searchesPerDay();
}

async function verifyOne(db: Db, id: string) {
  const facts = await leadFacts(db, id);
  if (!facts) throw new Error("Lead not found");
  // Cloudflare's free plan allows 50 outbound requests per page; keep verification well under it
  // (a page fetch can take a robots.txt request, a DNS lookup and a redirect).
  let budget = 34;
  const spend = (cost: number) => { budget -= cost; if (budget < 0) throw new Error("Request budget for this check used up"); };
  const result = await verifyBusiness(facts, {
    fetchPage: (url) => { spend(3); return safeFetchPage(url); },
    resolves: async (host) => { if (budget < 12) return false; spend(1); return resolvesPublicly(host); },
    search: await searchAllowed(db) ? (lead) => { spend(1); return webSearch(lead); } : undefined,  // Brave only, if configured
    secondOpinion: secondOpinionConfigured() ? (lead, url, evidence) => { spend(1); return secondOpinion(lead, url, evidence); } : undefined,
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
    await notify(`✅ Verification finished: ${totals.processed} checked, ${totals.failed} failed. ${count ?? 0} leads currently need a website.`);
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

// Has this person or company already been emailed (or is an email to them already drafted or queued)? See
// outreach_conflict in the database: same address, same business, same company domain, or same name in the same city.
async function outreachConflict(db: Db, businessId: string, email: string, stage: "draft" | "approve", ignoreMessage?: string) {
  const { data, error } = await db.rpc("outreach_conflict", { target_business: businessId, target_email: email,
    ignore_message: ignoreMessage ?? null, stage });
  if (error) return "the duplicate check could not run; try again";
  return (data as string | null) ?? null;
}

async function senderSettings(db: Db) {
  const { data } = await db.from("owner_settings")
    .select("sender_name,business_name,postal_address,offer,daily_limit,auto_send,gmail_address,gmail_token,gmail_access_token,gmail_access_expires_at").maybeSingle();
  return data ?? { sender_name: "", business_name: "", postal_address: "", offer: "", daily_limit: 50, auto_send: false, gmail_address: null, gmail_token: null,
    gmail_access_token: null, gmail_access_expires_at: null };
}

// confirmedCorporate: you confirmed in bulk that UK businesses are limited companies (a lead you marked as a sole
// trader or partnership stays blocked).
async function eligibilityFor(db: Db, businessId: string, email: string, confirmedPublication: boolean, messageId?: string, confirmedCorporate = false) {
  const [business, contact, suppression, settings] = await Promise.all([
    db.from("businesses").select("country,review_status,website_verdict,entity_type").eq("id", businessId).single(),
    db.from("business_contacts").select("status,source,no_marketing_notice").eq("business_id", businessId).eq("kind", "email").eq("value", email).maybeSingle(),
    db.from("suppressions").select("email").eq("email", email).maybeSingle(),
    senderSettings(db),
  ]);
  if (!business.data) throw new Error("Lead not found");
  const [official, duplicate] = await Promise.all([confirmedWebsite(db, businessId), outreachConflict(db, businessId, email, "approve", messageId)]);
  const result = checkEligibility({ confirmedWebsite: official,
    country: business.data.country, reviewStatus: business.data.review_status, websiteVerdict: business.data.website_verdict,
    entityType: confirmedCorporate && business.data.entity_type === "unknown" ? "corporate" : business.data.entity_type,
    contact: contact.data ? { status: contact.data.status, source: contact.data.source, noMarketingNotice: contact.data.no_marketing_notice } : null,
    suppressed: Boolean(suppression.data), confirmedPublication,
    sender: { senderName: settings.sender_name, businessName: settings.business_name, postalAddress: settings.postal_address },
  });
  if (duplicate) return { ...result, eligible: false, blockers: [...result.blockers, "Not approved: " + duplicate + "."] };
  return result;
}

// previous: the draft being regenerated, so the new one gets a different subject and greeting.
async function draftForLead(db: Db, businessId: string, previous?: { subject: string; body: string }) {
  const [{ data: lead }, settings] = await Promise.all([
    db.from("businesses").select("name,city,category,website_verdict,verified_website,website,verified_at").eq("id", businessId).single(),
    senderSettings(db),
  ]);
  if (!lead) return null;
  // An upgrade email must point to a specific improvement found on the site; without one, there is nothing to pitch.
  let improvements: string[] | undefined;
  if (lead.website_verdict === "upgrade") {
    improvements = await upgradeImprovements(db, businessId);
    if (!improvements.length) return { blocked: "no specific improvement is recorded for this website-upgrade lead" } as const;
  }
  return generateDraft({
    name: lead.name, city: lead.city, category: lead.category, verdict: lead.website_verdict, website: lead.verified_website,
    listedWebsite: lead.website, checkedAt: lead.verified_at, senderName: settings.sender_name, senderBusiness: settings.business_name, offer: settings.offer,
    improvements,
  }, undefined, Boolean(previous), previous);
}

async function upgradeImprovements(db: Db, businessId: string): Promise<string[]> {
  const { data } = await db.from("verification_checks").select("signals").eq("business_id", businessId).eq("verdict", "upgrade")
    .order("checked_at", { ascending: false }).limit(1).maybeSingle();
  const list = (data?.signals as { improvements?: unknown } | undefined)?.improvements;
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string").slice(0, 5) : [];
}

export async function createDraft(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "business"));
  const email = z.email().safeParse(field(form, "email").toLowerCase());
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  if (!email.success) return go("/leads/" + id.data, "Choose a recorded email address first.", "error");
  const { data: researched } = await db.from("businesses").select("research_at").eq("id", id.data).maybeSingle();
  if (!researched?.research_at) return go("/leads/" + id.data, "Not drafted: run Deep research on this lead first, so you never email a business that already has a website.", "error");
  const confirmed = await confirmedWebsite(db, id.data);
  if (confirmed) return go("/leads/" + id.data, `Not drafted: you confirmed this business has an official website (${confirmed}), so the new-website offer does not apply.`, "error");
  const duplicate = await outreachConflict(db, id.data, email.data, "draft");
  if (duplicate) return go("/leads/" + id.data, "Not drafted: " + duplicate + ".", "error");
  const draft = await draftForLead(db, id.data);
  if (!draft) return go("/leads", "Lead not found.", "error");
  if ("blocked" in draft) return go("/leads/" + id.data, "Not drafted: " + draft.blocked + ".", "error");
  const { data, error } = await db.from("messages").insert({ owner_id: owner(), business_id: id.data, to_email: email.data,
    subject: draft.subject, body: draft.body, generated_by: draft.generatedBy }).select("id").single();
  if (error?.code === "23505") return go("/leads/" + id.data, "Not drafted: this business already has an email (see Outreach).", "error");
  if (error || !data) return go("/leads/" + id.data, "Could not save the draft.", "error");
  return go("/outreach?message=" + data.id, (draft.generatedBy === "ai" ? "AI draft created. Review it before approving." : "Draft created from the template. Review it before approving."));
}

// Rewrites one draft (new subject, greeting and wording); the recipient and everything else stay the same. Only drafts
// change: a draft approved or deleted meanwhile is left alone.
async function regenerateOne(db: Db, id: string): Promise<{ ok: true; generatedBy: "ai" | "template" } | { ok: false; reason: string }> {
  const { data: message, error: readError } = await db.from("messages").select("business_id,status,subject,body,sequence_step").eq("id", id).maybeSingle();
  if (readError) return { ok: false, reason: "could not load the draft" };
  if (message?.status !== "draft") return { ok: false, reason: "only drafts can be regenerated" };
  if (message.sequence_step > 0) return { ok: false, reason: "follow-ups keep the wording you approved (not regenerated)" };
  const draft = await draftForLead(db, message.business_id, { subject: message.subject, body: message.body });
  if (!draft) return { ok: false, reason: "could not load the lead for this draft" };
  if ("blocked" in draft) return { ok: false, reason: "not regenerated: " + draft.blocked };
  const { data: saved, error } = await db.from("messages")
    .update({ subject: draft.subject, body: draft.body, generated_by: draft.generatedBy })
    .eq("id", id).eq("status", "draft").select("id").maybeSingle();
  if (error) return { ok: false, reason: "could not save the regenerated draft" };
  if (!saved) return { ok: false, reason: "only drafts can be regenerated" };
  return { ok: true, generatedBy: draft.generatedBy };
}

export async function regenerateDraft(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/outreach", "Invalid message.", "error");
  const back = "/outreach?message=" + id.data;
  const result = await regenerateOne(db, id.data);
  if (!result.ok) return go(back, result.reason.charAt(0).toUpperCase() + result.reason.slice(1) + ".", "error");
  return go(back, result.generatedBy === "ai" ? "Draft regenerated. Review it before approving." :
    "Draft regenerated from the template: new subject and greeting; the rest of the template wording stays the same.");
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
  // With "Approve automatically" on, your standing confirmation (UK limited company, Canada/Australia address published)
  // applies here too.
  const standing = await standingConfirmation(db);
  const eligibility = await eligibilityFor(db, message.business_id, message.to_email, standing || form.get("confirm_publication") === "on", id.data, standing);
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

// Sends one approved first email (see lib/sending.ts). "wait" means Gmail asked to slow down (the email is back in the
// queue, not failed); "daily" means a daily limit was reached; "blocked" means the database could not claim it now.
type Delivery = { failure: null } | { failure: string; hold?: "wait" | "daily" | "blocked" };
const signedInSteps = (db: Db): SendSteps => ({
  claim: (id) => db.rpc("claim_message", { message_id: id }),
  finish: (id, delivered, gmailMessage, gmailThread, failure) => db.rpc("finish_message", { message_id: id, delivered, gmail_message: gmailMessage,
    gmail_thread: gmailThread, failure }),
  release: (id, failure) => db.rpc("release_message", { message_id: id, failure }),
  cancel: (id, failure) => db.from("messages").update({ status: "cancelled", error: failure }).eq("id", id).eq("status", "approved"),
});
async function deliver(db: Db, id: string, settings: Awaited<ReturnType<typeof senderSettings>>, token: string): Promise<Delivery> {
  const { data: row } = await db.from("messages").select("businesses(website_verdict)").eq("id", id).maybeSingle();
  const business = row?.businesses as { website_verdict?: string } | { website_verdict?: string }[] | null | undefined;
  const verdict = (Array.isArray(business) ? business[0] : business)?.website_verdict ?? "";
  const outcome = await sendFirstEmail(signedInSteps(db), token, { gmail_address: settings.gmail_address!, sender_name: settings.sender_name,
    business_name: settings.business_name, postal_address: settings.postal_address }, id, verdict);
  switch (outcome.result) {
    case "sent": return { failure: null };
    case "daily": return { failure: outcome.reason, hold: "daily" };
    case "wait": return { failure: outcome.reason, hold: "wait" };
    case "login":
      // Nothing was sent: back in the queue, and a new access pass is fetched next step.
      await forgetAccessPass(db);
      return { failure: "Gmail asked for a fresh sign-in; the email is still queued and goes out on the next step.", hold: "wait" };
    case "blocked": return { failure: outcome.reason, hold: "blocked" };
    case "unknown": return { failure: "Its result is unknown (" + outcome.reason.slice(0, 120) + "). It is checked in Gmail Sent before anything else is sent, and never sent twice." };
    default: return { failure: outcome.reason };
  }
}

// First emails whose result was not recorded are settled from Gmail Sent before sending more, so none stays stuck in
// "sending" (each one used to block a slot of the daily limit for good).
async function settleStuckFirstEmails(db: Db, token: string) {
  const { data } = await db.rpc("stuck_first_emails");
  const stuck = (data ?? []) as Stuck[];
  if (!stuck.length) return 0;
  return settleStuck(stuck, token, (id, gmailMessage, gmailThread) =>
    db.rpc("settle_stuck_first_email", { message_id: id, gmail_message: gmailMessage, gmail_thread: gmailThread }));
}

async function gmailSession(db: Db) {
  const settings = await senderSettings(db);
  if (!settings.gmail_token || !settings.gmail_address) return go("/outreach", "Connect Gmail in Settings before sending.", "error");
  // Reuse the access pass while it has at least 2 minutes left (Google issues them for about an hour).
  if (settings.gmail_access_token && settings.gmail_access_expires_at && Date.parse(settings.gmail_access_expires_at) > Date.now() + 120_000) {
    try { return { settings, token: decrypt(settings.gmail_access_token) }; } catch { /* unreadable: get a new one below */ }
  }
  try {
    const fresh = await accessTokenWithExpiry(decrypt(settings.gmail_token));
    await db.from("owner_settings").update({ gmail_access_token: encrypt(fresh.token), gmail_access_expires_at: fresh.expiresAt.toISOString(),
      gmail_status: "connected", gmail_checked_at: new Date().toISOString() }).eq("owner_id", owner());
    return { settings, token: fresh.token };
  } catch (error) {
    // Only a real "invalid_grant" from Google asks you to reconnect; anything else is temporary.
    const problem = tokenProblem(error);
    if (problem.kind === "revoked") await db.from("owner_settings").update({ gmail_status: "needs_reconnect", gmail_access_token: null }).eq("owner_id", owner());
    return go("/outreach", problem.message, "error");
  }
}

// "Check connection" in Settings: asks Google now (not the saved pass) and shows the result.
export async function checkGmailConnection() {
  const db = await requireAdmin(true);
  const settings = await senderSettings(db);
  if (!settings.gmail_token) return go("/settings", "Gmail is not connected. Click Connect Gmail.", "error");
  // The success message is sent after the try block: going back to Settings works by throwing a special
  // Next.js signal, which a catch here would wrongly report as "Google could not be reached".
  let fresh: Awaited<ReturnType<typeof accessTokenWithExpiry>>;
  try {
    fresh = await accessTokenWithExpiry(decrypt(settings.gmail_token));
  } catch (error) {
    const problem = tokenProblem(error);
    if (problem.kind === "revoked") await db.from("owner_settings").update({ gmail_status: "needs_reconnect", gmail_access_token: null }).eq("owner_id", owner());
    return go("/settings", problem.message, "error");
  }
  await db.from("owner_settings").update({ gmail_access_token: encrypt(fresh.token), gmail_access_expires_at: fresh.expiresAt.toISOString(),
    gmail_status: "connected", gmail_checked_at: new Date().toISOString() }).eq("owner_id", owner());
  return go("/settings", "Gmail is connected and working.");
}

// Gmail no longer accepts the saved access pass (it can be withdrawn before it expires): forget it so the next step
// asks Google for a new one.
async function forgetAccessPass(db: Db) {
  await db.from("owner_settings").update({ gmail_access_token: null, gmail_access_expires_at: null }).eq("owner_id", owner());
}

// While sending, the inbox is checked for "Unsubscribe" replies at most every 10 minutes (and at the start of a run when
// the last check is older than that). A check that could not read Gmail does not count, so the next email tries again.
async function checkUnsubscribesWhileSending(db: Db, token: string) {
  const { data } = await db.from("owner_settings").select("unsubscribes_checked_at").eq("owner_id", owner()).maybeSingle();
  if (!unsubscribeCheckDue(data?.unsubscribes_checked_at)) return 0;
  return (await processUnsubscribes(db, token, 2)) ?? 0;
}

export async function sendApproved(form: FormData) {
  const db = await requireAdmin(true);
  const single = uuid.safeParse(field(form, "id"));
  const { settings, token } = await gmailSession(db);
  await settleStuckFirstEmails(db, token);
  await checkUnsubscribesWhileSending(db, token);  // never email someone who just unsubscribed
  // One email at a time: sending several in a row is what makes Gmail ask to slow down. "Send all approved" paces itself.
  // First emails only: approved follow-ups go out automatically at their scheduled time (stage 4).
  let query = db.from("messages").select("id").eq("status", "approved").eq("sequence_step", 0).order("approved_at").order("id").limit(1);
  if (single.success) query = query.eq("id", single.data);
  const { data } = await query;
  if (!data?.length) return go("/outreach", "There are no approved messages to send.");
  let sent = 0;
  const failures: string[] = [];
  for (const { id } of data) {
    const delivery = await deliver(db, id, settings, token);
    if (delivery.failure) failures.push(delivery.hold === "wait" ? "Gmail asked to slow down; the email is still queued. Try again in a minute." : delivery.failure);
    else sent++;
  }
  if (sent) await notify(`📤 Sent ${sent} approved email${sent === 1 ? "" : "s"}.`);
  return go("/outreach", `Sent ${sent} message${sent === 1 ? "" : "s"}.` + (failures.length ? " Issues: " + [...new Set(failures)].join("; ") : ""), failures.length && !sent ? "error" : "notice");
}

// "Check for replies" as a background task: 20 conversations per step (plus the inbox's unsubscribe requests in the
// first step, marked "inbox"), so each request stays small however many emails were sent. Reading 200 conversations
// in one request went over Cloudflare's free-plan processing limit (Error 1102). Same rules as before.
const replyStepSize = 20;
export async function replyBatch(ids: string[]): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const { settings, token } = await gmailSession(db);
  const result: BatchResult = { done: 0, skipped: [], found: [] };
  const messageIds = batchIds(ids.filter((id) => id !== "inbox"), replyStepSize);
  if (messageIds.length) {
    const { data } = await db.from("messages").select("id,to_email,gmail_thread_id,replied_at,businesses(name)").in("id", messageIds)
      .eq("status", "sent").not("gmail_thread_id", "is", null);
    const rows = data ?? [];
    let states = new Map<string, string>();
    try {
      states = await threadStates(token, rows.map((message) => message.gmail_thread_id!), settings.gmail_address!);
    } catch (error) {
      // Never assume "no reply": stop, so nothing is recorded from a failed read.
      result.stop = "Could not read Gmail (" + (error instanceof Error ? error.message : "unknown error").slice(0, 100) + "). Try again in a minute.";
      return result;
    }
    const { data: suppressed } = rows.length ? await db.from("suppressions").select("email").in("email", rows.map((row) => row.to_email)) : { data: [] };
    const blocked = new Set((suppressed ?? []).map((row) => row.email));
    for (const message of rows) {
      const state = states.get(message.gmail_thread_id!);
      const name = (message.businesses as unknown as { name: string } | null)?.name ?? message.to_email;
      if (state === "unsubscribed" && !blocked.has(message.to_email)) {
        if (!message.replied_at) await db.rpc("record_reply", { message_id: message.id });
        await stopEmailing(db, message.to_email);
        blocked.add(message.to_email);
        result.found!.push({ name, reason: "asked to unsubscribe (will not be emailed again)" });
        await notify(`🚫 ${name} asked to unsubscribe. They will not be emailed again.`);
      } else if (state === "replied" && !message.replied_at) {
        await db.rpc("record_reply", { message_id: message.id });
        result.found!.push({ name, reason: "replied" });
        await notify(`💬 Reply received from ${name}. Open LeadHunter to follow up.`);
      } else if (state === "bounced" && !blocked.has(message.to_email)) {
        await db.from("suppressions").upsert({ owner_id: owner(), email: message.to_email, reason: "bounced" }, { onConflict: "owner_id,email", ignoreDuplicates: true });
        blocked.add(message.to_email);
        result.found!.push({ name, reason: "bounced (address added to the suppression list)" });
      }
    }
    result.done += rows.length;
  }
  if (ids.includes("inbox")) {
    const stopped = await processUnsubscribes(db, token, 3);
    if (stopped === null) result.skipped.push({ name: "Inbox", reason: "could not read Gmail for unsubscribe requests this time; they are checked again before sending" });
    else if (stopped) result.found!.push({ name: `${stopped} address${stopped === 1 ? "" : "es"}`, reason: "unsubscribed by email" });
  }
  return result;
}

// ---------- Follow-ups (calendar) ----------

const followupsPage = "/followups";
const rpcError = (message: string) => message.replace(/^.*?:\s*/, "").slice(0, 160);

export async function setFollowupsEnabled(form: FormData) {
  const db = await requireAdmin(true);
  const enabled = field(form, "enabled") === "on";
  const { error } = await db.rpc("set_followups_enabled", { enabled });
  const back = safeReturn(field(form, "return"), followupsPage);
  if (error) return go(back, "Could not change the follow-up setting: " + rpcError(error.message), "error");
  return go(back, enabled ? "Follow-ups switched on. First emails sent from now on get Follow-up 1 after 7 days (prepared as drafts for your approval; nothing is sent automatically yet)."
    : "Follow-ups switched off. No new follow-ups are prepared.");
}

// Confirm a lead's time zone yourself: only a zone used in its state or province is accepted.
export async function confirmLeadLocation(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const zone = field(form, "time_zone");
  if (!id.success) return go(followupsPage, "Invalid lead.", "error");
  const { data: lead } = await db.from("businesses").select("name,subdivision_code").eq("id", id.data).maybeSingle();
  const place = lead?.subdivision_code ? (subdivisionZones as unknown as Record<string, { name: string; zones: string[] }>)[lead.subdivision_code] : undefined;
  if (!lead || !place) return go(followupsPage, "This lead's state or province is unknown, so its time zone cannot be set here.", "error");
  if (!place.zones.includes(zone)) return go(followupsPage, `Pick one of the time zones used in ${place.name}.`, "error");
  const { error } = await db.rpc("confirm_lead_location", { target: id.data, zone });
  if (error) return go(followupsPage, "Could not confirm the location: " + rpcError(error.message), "error");
  return go(followupsPage, `${lead.name}: time zone confirmed (${zone}). Its follow-ups are scheduled again.`);
}

export async function skipFollowup(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go(followupsPage, "Invalid follow-up.", "error");
  const { error } = await db.rpc("skip_followup", { target: id.data });
  if (error) return go(followupsPage, "Could not skip it: " + rpcError(error.message), "error");
  return go(followupsPage, "Follow-up skipped. This business will not be followed up again.");
}

export async function endFollowups(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "business"));
  if (!id.success) return go(followupsPage, "Invalid lead.", "error");
  const { error } = await db.rpc("end_followups", { target_business: id.data });
  if (error) return go(followupsPage, "Could not end the follow-ups: " + rpcError(error.message), "error");
  return go(followupsPage, "Follow-ups ended for this business. It will not be followed up again.");
}

export async function setFollowupsSending(form: FormData) {
  const db = await requireAdmin(true);
  const mode = field(form, "mode");
  if (!["off", "dry_run", "live"].includes(mode)) return go(followupsPage, "Unknown sending mode.", "error");
  const { error } = await db.rpc("set_followups_sending", { mode });
  if (error) return go(followupsPage, "Could not change sending: " + rpcError(error.message), "error");
  return go(followupsPage, mode === "live" ? "Follow-up sending is live: approved follow-ups now go out automatically in each business's 10:00–16:00 window."
    : mode === "dry_run" ? "Dry run: approved follow-ups are checked at their time and recorded as \u201cwould have been sent\u201d; nothing is sent."
    : "Follow-up sending is off: approved follow-ups wait.");
}

// You checked Gmail for a follow-up whose result was not recorded.
export async function resolveFollowup(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go(followupsPage, "Invalid follow-up.", "error");
  const wasSent = field(form, "sent") === "yes";
  const { error } = await db.rpc("resolve_followup", { target: id.data, was_sent: wasSent });
  if (error) return go(followupsPage, "Could not record it: " + rpcError(error.message), "error");
  return go(followupsPage, wasSent ? "Recorded as sent." : "Recorded as not sent: it goes out on its next sending day.");
}

export async function moveFollowup(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const day = field(form, "day");
  if (!id.success || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return go(followupsPage, "Pick a day.", "error");
  const { error } = await db.rpc("move_followup", { target: id.data, day });
  if (error) return go(followupsPage, "Not moved: " + rpcError(error.message), "error");
  return go(followupsPage, "Follow-up moved to " + day + ".");
}

// ---------- Settings ----------

export async function saveSettings(form: FormData) {
  const db = await requireAdmin(true);
  const parsed = z.object({
    sender_name: z.string().max(120), business_name: z.string().max(160), postal_address: z.string().max(400),
    offer: z.string().max(1000),
  }).safeParse({ sender_name: field(form, "sender_name"), business_name: field(form, "business_name"), postal_address: field(form, "postal_address"),
    offer: field(form, "offer") });
  // The daily sending limit has its own section (saveDailyLimit), so saving these never changes it.
  if (!parsed.success) return go("/settings", "Check the settings values.", "error");
  const { error } = await db.from("owner_settings").upsert({ owner_id: owner(), ...parsed.data, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) return go("/settings", "Could not save settings.", "error");
  return go("/settings", "Settings saved.");
}

// The daily sending limit: your own number (1–500) or back to 50. It is read back after saving, so "saved" means the
// database really holds it.
export async function saveDailyLimit(form: FormData) {
  const db = await requireAdmin(true);
  const wanted = field(form, "mode") === "default" ? defaultDailyLimit : Number(field(form, "daily_limit"));
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > maxDailyLimit) {
    return go("/settings", `Enter a whole number from 1 to ${maxDailyLimit} for the daily limit.`, "error");
  }
  const { error } = await db.from("owner_settings").upsert({ owner_id: owner(), daily_limit: wanted, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) return go("/settings", "Could not save the daily limit. Nothing was changed; try again.", "error");
  const { data: stored } = await db.from("owner_settings").select("daily_limit").eq("owner_id", owner()).maybeSingle();
  if (stored?.daily_limit !== wanted) return go("/settings", "The daily limit could not be confirmed as saved. Refresh the page to see the current value.", "error");
  return go("/settings", `Daily sending limit saved: ${wanted} email${wanted === 1 ? "" : "s"} a day${wanted === defaultDailyLimit ? " (the default)" : ""}.`);
}

// "Send automatically" (Settings): the scheduled job sends approved first emails up to the daily limit.
export async function setAutoSend(form: FormData) {
  const db = await requireAdmin(true);
  const on = field(form, "on") === "on";
  const { error } = await db.from("owner_settings").upsert({ owner_id: owner(), auto_send: on, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) return go("/settings", "Could not change automatic sending. Nothing was changed; try again.", "error");
  return go("/settings", on ? "Automatic sending is on: approved first emails go out every 15 minutes, up to your daily limit."
    : "Automatic sending is off. Approved emails wait for you to press Send.");
}

// "Approve automatically" (Settings): the scheduled job approves drafts with the checks of "Confirm & approve all drafts".
export async function setAutoApprove(form: FormData) {
  const db = await requireAdmin(true);
  const on = field(form, "on") === "on";
  const { error } = await db.from("owner_settings").upsert({ owner_id: owner(), auto_approve: on, updated_at: new Date().toISOString() }, { onConflict: "owner_id" });
  if (error) return go("/settings", "Could not change automatic approval. Nothing was changed; try again.", "error");
  return go("/settings", on ? "Automatic approval is on: drafts that pass every check are approved every 15 minutes."
    : "Automatic approval is off. Drafts wait for your approval.");
}

// "Emails per run" (Settings): 1 to 30.
export async function savePerRunLimit(form: FormData) {
  const db = await requireAdmin(true);
  const wanted = Number(field(form, "per_run_limit"));
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 30) return go("/settings", "Enter a whole number from 1 to 30 for emails per run.", "error");
  const { error } = await db.rpc("set_per_run_limit", { per_run: wanted });
  if (error) return go("/settings", "Could not save emails per run. Nothing was changed; try again.", "error");
  return go("/settings", `Saved: up to ${wanted} email${wanted === 1 ? "" : "s"} per run.`);
}

export async function disconnectGmail() {
  const db = await requireAdmin(true);
  await db.from("owner_settings").update({ gmail_address: null, gmail_token: null, gmail_access_token: null, gmail_access_expires_at: null,
    gmail_status: null, gmail_checked_at: null }).eq("owner_id", owner());
  return go("/settings", "Gmail disconnected. You can also revoke access at myaccount.google.com/permissions.");
}

export async function testTelegram() {
  await requireAdmin(true);
  const result = await sendTelegram("👋 LeadHunter AI test notification.");
  return go("/settings", result.ok ? "Telegram test message sent. Check your Telegram." : result.reason, result.ok ? "notice" : "error");
}

// The scheduled job (Cloudflare's timer, every 5 minutes) proves itself before follow-ups are built: connecting stores
// the hash of its key so it can record heartbeats; the Gmail test is carried out by its next run.
export async function connectScheduler() {
  const db = await requireAdmin(true);
  let hash: string;
  try {
    hash = schedulerKeyHash();
  } catch {
    return go("/settings", "LEADHUNTER_SECRET is not set in Cloudflare, so the scheduler cannot be connected.", "error");
  }
  const { error } = await db.rpc("scheduler_register", { key_hash: hash });
  if (error) return go("/settings", "Could not connect the scheduler: " + error.message.slice(0, 120), "error");
  return go("/settings", "Scheduler connected. Its first heartbeat appears within 5 minutes.");
}

export async function requestGmailTest() {
  const db = await requireAdmin(true);
  const { data, error } = await db.rpc("request_gmail_test");
  if (error) return go("/settings", "Could not ask for the Gmail test: " + error.message.slice(0, 120), "error");
  return go("/settings", data ? "Gmail test requested. The scheduled job runs it within 5 minutes and sends one email to your own address."
    : "A Gmail test is already waiting or running.");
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
    if (status.data === "won") await notify(`🏆 Deal won: ${data.title} — ${(data.amount_cents / 100).toFixed(2)} ${data.currency}`);
  }
  return go(back, "Deal updated.");
}

// ---------- Stored discovery ----------

export async function saveStoredPlaces(form: FormData) {
  const db = await requireAdmin(true);
  const back = /^\/discover(\?[\w=&%.:+-]*)?$/.test(field(form, "return")) ? field(form, "return") : "/discover";
  let ids = form.getAll("ids").map(String).filter((value) => uuid.safeParse(value).success).slice(0, 200);
  // Leads ticked on the deep research page ("lead:<id>") are already saved: they open in My leads with the new ones.
  const pickedLeads = form.getAll("ids").map(String).filter((value) => value.startsWith("lead:")).map((value) => value.slice(5))
    .filter((value) => uuid.safeParse(value).success).slice(0, 300);
  if (!ids.length && pickedLeads.length && field(form, "mode") !== "all") {
    return go("/leads?" + new URLSearchParams({ pick: pickedLeads.join(","), back }), `Here are the ${pickedLeads.length} lead${pickedLeads.length === 1 ? "" : "s"} you ticked, all selected.`);
  }
  if (field(form, "mode") === "all") {
    const { filters, coverage } = resolveFilters(Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)])), await loadLocationIndex(db, field(form, "subdivision"), field(form, "city")));
    if (coverage !== "covered") return go(back, "There is no indexed data for this location.", "error");
    const { data, error } = await orderStored(applyStoredFilters(db.from(placesView(filters)).select("id"), filters), filters).limit(200);
    if (error) return go(back, "Could not load the matching businesses.", "error");
    ids = data.map((row) => row.id);
  }
  if (!ids.length) return go(back, "Select at least one business to save.", "error");
  const outcome = await savePlaces(db, ids);
  if ("problem" in outcome) return go(back, outcome.problem, "error");
  const { imported, duplicates, skipped, withWebsite, researching, evidenceSaved, identities, jobIds } = outcome;
  if (form.get("verify") === "on" && identities.length) {
    const { data: saved } = await db.from("businesses").select("id").in("identity", identities).eq("website_verdict", "unchecked");
    if (saved?.length) return createVerifyJob(db, saved.map((row) => row.id));
  }
  const message = `Saved ${imported} new lead${imported === 1 ? "" : "s"}` + (duplicates ? `; ${duplicates} were already saved` : "") +
    (skipped ? `; ${skipped} skipped (missing location or name)` : "") + (withWebsite ? `; ${withWebsite} skipped because they have a website` : "") +
    ". Here they are, all selected." + (researching ? ` Deep research started automatically for ${researching} not yet researched — they are sorted in a few minutes (refresh).` : "") +
    (evidenceSaved ? "" : " Warning: their emails and phone numbers could not be stored, so drafting will skip them.");
  // Take the user straight to the businesses they just saved, with a way back to the search.
  if (jobIds.length) return go("/leads?" + new URLSearchParams({ batch: jobIds.join(","), back, ...(pickedLeads.length ? { pick: pickedLeads.join(",") } : {}) }), message);
  if (pickedLeads.length) return go("/leads?" + new URLSearchParams({ pick: pickedLeads.join(","), back }), message);
  return go(back, message);
}

// Saves businesses from the stored data as leads (at most 200 per call: the free database stops a request after ~8
// seconds). Every region goes in ONE request: Cloudflare's free plan allows about 50 requests per page action.
type Saved = { imported: number; duplicates: number; skipped: number; withWebsite: number; researching: number; evidenceSaved: boolean;
  identities: string[]; jobIds: string[] };
async function savePlaces(db: Db, ids: string[]): Promise<Saved | { problem: string }> {
  const [{ data: found, error }, datasets] = await Promise.all([
    db.from("active_places").select(placeColumns).in("id", ids.slice(0, 200)),
    loadDatasets(db),
  ]);
  if (error || !found?.length) return { problem: "The selected businesses are no longer in the active dataset. Refresh and try again." };
  // A business found to have a website is never saved as a lead for the new-website offer.
  const hasWebsite = (place: Place) => place.prospect_status === "has_website" || place.research_status === "website";
  const withWebsite = (found as unknown as Place[]).filter(hasWebsite).length;
  const places = (found as unknown as Place[]).filter((place) => !hasWebsite(place));
  const saved: Saved = { imported: 0, duplicates: 0, skipped: 0, withWebsite, researching: 0, evidenceSaved: true, identities: [], jobIds: [] };
  if (!places.length) return saved;
  const datasetMap = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  const groups = new Map<string, Place[]>();
  for (const place of places) groups.set(place.dataset_id, [...(groups.get(place.dataset_id) ?? []), place]);
  const batches: Record<string, unknown>[] = [];
  for (const [datasetId, group] of groups) {
    const dataset = datasetMap.get(datasetId);
    if (!dataset) continue;
    const result = placesToLeadRecords(group, datasetMap);
    saved.skipped += result.invalid;
    if (!result.records.length) continue;
    const license = `${dataset.attribution} — ${dataset.license}` + (dataset.source_timestamp ? ` (data as of ${dataset.source_timestamp.slice(0, 10)})` : "");
    batches.push({ records: result.records, total_scanned: result.scanned, invalid_rows: result.invalid, excluded_rows: result.excluded,
      source_license: license.slice(0, 200), provider_name: dataset.source });
    saved.identities.push(...result.records.map((record) => record.identity));
  }
  if (batches.length) {
    const { data, error: saveError } = await db.rpc("import_stored_groups", { groups: batches });
    if (saveError) {
      console.error(JSON.stringify({ event: "stored_save_failed", code: saveError.code, message: saveError.message?.slice(0, 120) }));
      return { problem: "Could not save the selected businesses. Please retry." };
    }
    for (const job of (data ?? []) as { job: string; imported: number; deduplicated: number }[]) {
      saved.jobIds.push(job.job); saved.imported += job.imported ?? 0; saved.duplicates += job.deduplicated ?? 0;
    }
  }
  saved.evidenceSaved = await carryOverEvidence(db, places);
  // Backup: fills in anything the step above missed (one request), so saved leads always have their contacts.
  const { error: repairError } = await db.rpc("repair_lead_evidence");
  if (!repairError) saved.evidenceSaved = true;
  // Saved leads not researched yet are deep-researched automatically, straight away (no button to press).
  if (saved.identities.length) {
    const { data: unresearched } = await db.from("businesses").select("id").in("identity", saved.identities).is("research_at", null)
      .eq("stage", "prospect").limit(200);
    if (unresearched?.length) {
      const { data: queued } = await db.rpc("request_research", { place_ids: [], business_ids: unresearched.map((row) => row.id) });
      saved.researching = Number(queued ?? 0);
      if (saved.researching) await startResearchRun();
    }
  }
  return saved;
}

// "Save selected as leads" as a background task (50 per step, with progress and Cancel), so any number can be saved.
export async function saveBatch(ids: string[]): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const step = batchIds(ids, 50);
  if (!step.length) return { done: 0, skipped: [] };
  const outcome = await savePlaces(db, step);
  if ("problem" in outcome) return { done: 0, skipped: [{ name: `${step.length} businesses`, reason: outcome.problem }] };
  const skipped: BatchResult["skipped"] = [];
  if (outcome.duplicates) skipped.push({ name: `${outcome.duplicates} business${outcome.duplicates === 1 ? "" : "es"}`, reason: "already saved" });
  if (outcome.withWebsite) skipped.push({ name: `${outcome.withWebsite} business${outcome.withWebsite === 1 ? "" : "es"}`, reason: "have a website" });
  if (outcome.skipped) skipped.push({ name: `${outcome.skipped} business${outcome.skipped === 1 ? "" : "es"}`, reason: "missing location or name" });
  return { done: outcome.imported, skipped,
    note: outcome.researching ? "Deep research starts automatically for the new leads." : undefined };
}

// Saved leads keep the overnight check result and every contact the sources listed, so the website
// is not checked twice and phone numbers, emails and social profiles are ready on the lead page.
const prospectToVerdict: Record<string, string> = {
  has_website: "owned", likely_prospect: "no_website_found", social_only: "third_party_only", broken_website: "unreachable", needs_review: "ambiguous",
  website_upgrade: "upgrade",
};
async function carryOverEvidence(db: Db, places: Place[]): Promise<boolean> {
  const { data: leads } = await db.from("businesses").select("id,identity,website_verdict,review_status").in("identity", places.map((place) => place.identity));
  const byIdentity = new Map((leads ?? []).map((lead) => [lead.identity, lead]));
  const contacts: Record<string, unknown>[] = [];
  const checks: Record<string, unknown>[] = [];
  // Collected and sent in one request at the end: Cloudflare allows only about 50 requests per page.
  const changes: { id: string; verdict: string | null; url: string | null; checked_at: string | null; closed: boolean;
    research_at: string | null; research_status: string | null }[] = [];
  for (const place of places) {
    const lead = byIdentity.get(place.identity);
    if (!lead) continue;
    const verdict = prospectToVerdict[place.prospect_status];
    const closed = place.prospect_status === "closed" && lead.review_status === "new";
    // The deep-research result comes along too: researched with no website found means qualified, ready to draft.
    if ((verdict && lead.website_verdict === "unchecked") || closed || place.research_at) {
      changes.push({ id: lead.id, verdict: verdict && lead.website_verdict === "unchecked" ? verdict : null, url: place.web_url,
        checked_at: place.web_checked_at, closed, research_at: place.research_at, research_status: place.research_status });
    }
    if (verdict && lead.website_verdict === "unchecked") {
      checks.push({ owner_id: owner(), business_id: lead.id, kind: "website", method: "bulk_check", url: place.web_url, verdict: verdict.slice(0, 40),
        reasoning: [`Overnight check ${place.web_checked_at?.slice(0, 10) ?? ""}: ${place.web_reason ?? "no website found"}`,
          place.overture_checked_at ? (place.overture_name ? `Overture Maps lists "${place.overture_name}"` +
            (place.overture_websites?.length ? ` with website ${place.overture_websites[0]}` : " without a website of its own") +
            (place.overture_socials?.length ? ` and ${place.overture_socials.length} social profile(s).` : ".") : "No matching Overture Maps record.") : ""]
          .concat(place.web_improvements?.length ? ["Basic free-builder website. Improvements: " + place.web_improvements.join(" ")] : [])
          .filter(Boolean).join(" ").slice(0, 2000), signals: place.web_improvements?.length ? { improvements: place.web_improvements } : {} });
    }
    const add = (kind: string, value: string | null | undefined, source: string) => {
      if (!value) return;
      let normalized = value.trim();
      if (kind === "phone") {
        const parsed = parsePhoneNumberFromString(normalized, (place.country || "US") as CountryCode);
        if (!parsed?.isValid()) return;
        normalized = parsed.number;
      } else if (kind === "email") {
        normalized = normalized.toLowerCase();
        if (!z.email().safeParse(normalized).success) return;
      } else if (!/^https?:\/\//i.test(normalized)) return;
      if (!contacts.some((contact) => contact.business_id === lead.id && contact.kind === kind && contact.value === normalized)) {
        contacts.push({ owner_id: owner(), business_id: lead.id, kind, value: normalized.slice(0, 2048), source, source_url: kind === "social" ? normalized : place.source_url });
      }
    };
    add("phone", place.phone, "listing");
    add("email", place.email, "listing");
    if (place.website_status === "third_party_only") add("social", place.website, "listing");
    (place.overture_phones ?? []).forEach((phone) => add("phone", phone, "overture"));
    (place.overture_emails ?? []).forEach((email) => add("email", email, "overture"));
    (place.overture_socials ?? []).forEach((social) => add("social", social, "overture"));
  }
  const results = await Promise.all([
    changes.length ? db.rpc("apply_lead_verdicts", { changes }) : null,
    contacts.length ? db.from("business_contacts").upsert(contacts, { onConflict: "owner_id,business_id,kind,value", ignoreDuplicates: true }) : null,
    checks.length ? db.from("verification_checks").insert(checks) : null,
  ]);
  for (const result of results) {
    if (result?.error) {
      console.error(JSON.stringify({ event: "carry_over_failed", code: result.error.code, message: result.error.message.slice(0, 200) }));
      return false;
    }
  }
  return true;
}

export async function logContact(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "business"));
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  const parsed = z.object({
    channel: z.enum(["phone", "social", "email", "in_person", "other"]),
    outcome: z.enum(["no_answer", "voicemail", "sent", "interested", "not_interested", "do_not_contact", "call_back", "wrong_number"]),
    note: z.string().max(1000),
  }).safeParse({ channel: field(form, "channel"), outcome: field(form, "outcome"), note: String(form.get("note") ?? "").trim() });
  if (!parsed.success) return go("/leads/" + id.data, "Choose how you contacted them and what happened.", "error");
  const { error } = await db.from("contact_attempts").insert({ owner_id: owner(), business_id: id.data, ...parsed.data });
  if (error) return go("/leads/" + id.data, "Could not record the contact.", "error");
  if (parsed.data.outcome === "interested") await notify(`🔥 ${field(form, "name") || "A lead"} is interested (${parsed.data.channel}).`);
  const labels: Record<string, string> = { do_not_contact: "Recorded. This business is now marked Do not contact.",
    interested: "Great! Recorded as interested.", not_interested: "Recorded as not interested." };
  return go("/leads/" + id.data, labels[parsed.data.outcome] ?? "Contact recorded.");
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

// The latest website finding you recorded (or confirmed), or a deep-research result, decides whether it has an official website.
const findingVerdicts = ["official_website", "not_official", "social_or_directory", "no_official_found"] as const;
export async function confirmedWebsite(db: Db, businessId: string): Promise<string | null> {
  // Your own finding always wins; without one, the latest deep-research result counts.
  const latest = (column: "kind" | "method", value: string) => db.from("verification_checks").select("verdict,url").eq("business_id", businessId)
    .eq(column, value).in("verdict", [...findingVerdicts]).order("checked_at", { ascending: false }).limit(1).maybeSingle();
  const { data: manual } = await latest("kind", "manual");
  const data = manual ?? (await latest("method", "deep_research")).data;
  return data?.verdict === "official_website" ? data.url ?? "confirmed" : null;
}

const findingSchema = z.object({ id: uuid, finding: z.enum(findingVerdicts), url: z.string().max(2048).optional(), notes: z.string().max(1000).optional(),
  query: z.string().max(300).optional(), source: z.enum(["your_search", "google_check"]).optional() });
export async function recordFinding(form: FormData) {
  const db = await requireAdmin(true);
  const parsed = findingSchema.safeParse(Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value).trim() || undefined])));
  if (!parsed.success) return go("/leads", "Choose what you found.", "error");
  const { id, finding, notes, query, source } = parsed.data;
  const back = "/leads/" + id + "#findings";
  const url = parsed.data.url ? cleanUrl(parsed.data.url) : null;
  if (["official_website", "not_official"].includes(finding) && !url) return go(back, "Enter the website link (for example https://example.com).", "error");
  const by = source === "google_check" ? "You reviewed a Google check result" : "Your Google search" + (query ? ` for "${query}"` : "");
  const { error } = await db.from("verification_checks").insert({ owner_id: owner(), business_id: id, kind: "manual", method: "manual", url,
    verdict: finding, reasoning: (by + ": " + findingLabels[finding] + (url ? " — " + url : "") + "." + (notes ? " Notes: " + notes : "")).slice(0, 2000),
    signals: { source: source ?? "your_search", query: query ?? null } });
  if (error) return go(back, "Could not save your finding.", "error");
  if (finding === "official_website") {
    await db.from("businesses").update({ website_verdict: "owned", verified_website: url, verified_at: new Date().toISOString() }).eq("id", id);
    await cancelOpenDrafts(db, id);
    return go(back, "Saved: Has an official website. Email outreach for the new-website offer is now blocked for this lead.");
  }
  return go(back, "Saved: " + findingLabels[finding] + ".");
}

async function cancelOpenDrafts(db: Db, businessId: string) {
  await db.from("messages").update({ status: "cancelled" }).eq("business_id", businessId).in("status", ["draft", "approved"]);
}

// On-demand Google check for a saved lead (Gemini with Google Search grounding). It never changes the lead by
// itself: a possible website is shown for you to confirm or reject.
export async function googleCheckNow(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  if (!id.success) return go("/leads", "Invalid lead.", "error");
  const back = "/leads/" + id.data + "#findings";
  if (!groundingEnabled()) return go(back, "The automatic Google check is off. Use Search on Google and record what you find.", "error");
  const facts = await leadFacts(db, id.data);
  if (!facts) return go("/leads", "Lead not found.", "error");
  let possible: string | null;
  try {
    const result = await googleSearch(facts);
    possible = result.claimed && !isThirdPartyHost(new URL(result.claimed).hostname) ? result.claimed : null;
    await db.from("verification_checks").insert({ owner_id: owner(), business_id: id.data, kind: "website", method: "web_search", url: possible,
      verdict: possible ? "possible_website" : "no_official_found",
      reasoning: (possible ? `Google (via Gemini) found a possible website: ${possible}.` : "Google (via Gemini): no official website found in this search.") +
        (result.summary.trim() ? " " + result.summary.trim() : ""), signals: { provider: result.provider, candidates: result.urls } });
  } catch (error) {
    return go(back, "Google check failed: " + (error instanceof Error ? error.message : "unknown error").slice(0, 150), "error");
  }
  // Outside the try block: going back to the lead page throws Next.js's own signal, which is not a failure.
  return go(back, possible ? "Google found a possible website. Confirm whether it belongs to this business." : "No official website found in this search.");
}

// One-click review status from the lead page's action bar.
export async function quickReview(form: FormData) {
  const db = await requireAdmin(true);
  const id = uuid.safeParse(field(form, "id"));
  const status = z.enum(reviewStatuses).safeParse(field(form, "review_status"));
  if (!id.success || !status.success) return go("/leads", "Invalid review update.", "error");
  const { error } = await db.from("businesses").update({ review_status: status.data }).eq("id", id.data);
  if (error) return go("/leads/" + id.data, "Could not update the lead.", "error");
  return go("/leads/" + id.data, "Marked as " + status.data.replaceAll("_", " ") + ".");
}

// ---- Bulk email: draft, approve and send in small batches. The page calls these repeatedly so each request
// stays inside Cloudflare's per-request limits; the daily sending limit is enforced by the database.
// waitSeconds: the page pauses this long before the next step; note: shown while it waits.
export interface BatchResult { done: number; skipped: { name: string; reason: string }[]; remaining?: number; stop?: string; waitSeconds?: number; note?: string;
  // What a step found (for example replies), listed in the progress panel.
  found?: { name: string; reason: string }[] }
// Seconds between two emails when sending in bulk: slow enough that Gmail never asks to slow down.
const sendGapSeconds = 15;
// Cloudflare's free plan allows about 50 outbound requests per page load, so each step of a bulk action handles only
// as many items as fit: drafting can take up to ~12 requests per lead (details, AI writer, save), so 3 per step;
// approving ~10 (4 per step); sending one email per step. The page's BatchRunner sends the same sizes.
const draftStepSize = 3;
const approveStepSize = 4;  // ~10 requests each: the message, the eligibility checks, the duplicate check, the update
const batchIds = (ids: unknown, size = 5) => (Array.isArray(ids) ? ids : []).map(String).filter((id) => uuid.safeParse(id).success).slice(0, size);

export async function draftBatch(ids: string[]): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const result: BatchResult = { done: 0, skipped: [] };
  for (const id of batchIds(ids, draftStepSize)) {
    const [{ data: lead }, { data: contacts }, { count: open }] = await Promise.all([
      db.from("businesses").select("name,review_status,email,research_at").eq("id", id).maybeSingle(),
      db.from("business_contacts").select("value,status").eq("business_id", id).eq("kind", "email").neq("status", "rejected"),
      db.from("messages").select("id", { count: "exact", head: true }).eq("business_id", id).in("status", ["draft", "approved", "sending", "sent"]),
    ]);
    const name = lead?.name ?? "Unknown lead";
    if (!lead) { result.skipped.push({ name, reason: "not found" }); continue; }
    if (["poor_fit", "do_not_contact"].includes(lead.review_status)) { result.skipped.push({ name, reason: "marked " + lead.review_status.replaceAll("_", " ") }); continue; }
    if (!lead.research_at) { result.skipped.push({ name, reason: "deep research it first" }); continue; }
    if (open) { result.skipped.push({ name, reason: "already has an email" }); continue; }
    const rank = (status: string) => ["confirmed", "corroborated", "source_listed"].indexOf(status);
    let email = (contacts ?? []).filter((contact) => rank(contact.status) >= 0).sort((a, b) => rank(a.status) - rank(b.status))[0]?.value;
    // Safety net: the lead's listed email, if its contact record is missing (e.g. a save that was cut short).
    const listed = (lead.email ?? "").trim().toLowerCase();
    if (!email && !(contacts ?? []).length && z.email().safeParse(listed).success) {
      await db.from("business_contacts").upsert({ owner_id: owner(), business_id: id, kind: "email", value: listed, source: "listing" },
        { onConflict: "owner_id,business_id,kind,value", ignoreDuplicates: true });
      email = listed;
    }
    if (!email) { result.skipped.push({ name, reason: "no email address" }); continue; }
    // Never the same person or company twice (same address, business, company domain, or name in the same city).
    const duplicate = await outreachConflict(db, id, email, "draft");
    if (duplicate) { result.skipped.push({ name, reason: duplicate }); continue; }
    if (await confirmedWebsite(db, id)) { result.skipped.push({ name, reason: "has an official website" }); continue; }
    if (lead.review_status !== "qualified") await db.from("businesses").update({ review_status: "qualified" }).eq("id", id);
    const draft = await draftForLead(db, id);
    if (!draft) { result.skipped.push({ name, reason: "could not write the draft" }); continue; }
    if ("blocked" in draft) { result.skipped.push({ name, reason: draft.blocked }); continue; }
    const { error } = await db.from("messages").insert({ owner_id: owner(), business_id: id, to_email: email,
      subject: draft.subject, body: draft.body, generated_by: draft.generatedBy });
    if (error) result.skipped.push({ name, reason: error.code === "23505" ? "already has an email" : "could not save the draft" });
    else result.done++;
  }
  return result;
}

export async function approveBatch(ids: string[]): Promise<BatchResult> {
  return approveDrafts(ids, false);
}

// "Confirm & approve all drafts": one tick confirms what the law needs where you cannot check it automatically: in
// Canada/Australia each address is published by the business with no "no marketing" note; in the UK each business is a
// limited company (Ltd, PLC, LLP). Every other check still applies to each draft.
export async function approveConfirmedBatch(ids: string[]): Promise<BatchResult> {
  return approveDrafts(ids, true);
}

// "Approve automatically" in Settings is your standing confirmation for every draft (UK: limited company; Canada and
// Australia: address published), so every approve button uses it while it is on.
async function standingConfirmation(db: Db) {
  const { data } = await db.from("owner_settings").select("auto_approve").maybeSingle();
  return Boolean(data?.auto_approve);
}

async function approveDrafts(ids: string[], confirmedByTick: boolean): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const confirmed = confirmedByTick || await standingConfirmation(db);
  const result: BatchResult = { done: 0, skipped: [] };
  for (const id of batchIds(ids, approveStepSize)) {
    const { data: message } = await db.from("messages").select("business_id,to_email,status,businesses(name,country)").eq("id", id).maybeSingle();
    const business = message?.businesses as unknown as { name: string; country: string } | null;
    const name = business?.name ?? message?.to_email ?? "Unknown message";
    if (!message || message.status !== "draft") { result.skipped.push({ name, reason: "not a draft" }); continue; }
    const published = Boolean(business && ["CA", "AU"].includes(business.country));
    if (published && !confirmed) { result.skipped.push({ name, reason: "Canada/Australia: use \"Confirm & approve all drafts\", or open it and confirm the address is published" }); continue; }
    const eligibility = await eligibilityFor(db, message.business_id, message.to_email, confirmed && published, id, confirmed);
    if (!eligibility.eligible) { result.skipped.push({ name, reason: eligibility.blockers.join(" ") }); continue; }
    const { error } = await db.from("messages").update({ status: "approved",
      eligibility: { ...eligibility, checked_at: new Date().toISOString(), ...(confirmed ? { confirmed_in_bulk: business?.country === "GB" ? "limited company" : published ? "address published" : true } : {}) } })
      .eq("id", id).eq("status", "draft");
    if (error) result.skipped.push({ name, reason: "could not approve" });
    else result.done++;
  }
  return result;
}

// Regenerating in bulk: each step handles as many drafts as drafting does (an AI call each).
export async function regenerateBatch(ids: string[]): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const result: BatchResult = { done: 0, skipped: [] };
  for (const id of batchIds(ids, draftStepSize)) {
    const outcome = await regenerateOne(db, id);
    if (outcome.ok) { result.done++; continue; }
    const { data } = await db.from("messages").select("to_email,businesses(name)").eq("id", id).maybeSingle();
    const name = (data?.businesses as unknown as { name: string } | null)?.name ?? data?.to_email ?? "Unknown message";
    result.skipped.push({ name, reason: outcome.reason });
  }
  return result;
}

export async function sendBatch(): Promise<BatchResult> {
  const db = await requireAdmin(true);
  const { settings, token } = await gmailSession(db);
  const result: BatchResult = { done: 0, skipped: [] };
  await settleStuckFirstEmails(db, token);
  const stopped = await checkUnsubscribesWhileSending(db, token);  // never email someone who just unsubscribed
  if (stopped) result.skipped.push({ name: `${stopped} address${stopped === 1 ? "" : "es"}`, reason: "unsubscribed by email; their emails were cancelled" });
  // One email per step; the page waits between steps so Gmail never sees a burst (bursts get HTTP 403 "slow down").
  // First emails only: approved follow-ups go out automatically at their scheduled time (stage 4).
  const { data } = await db.from("messages").select("id,to_email").eq("status", "approved").eq("sequence_step", 0).order("approved_at").order("id").limit(1);
  for (const { id, to_email } of data ?? []) {
    const delivery = await deliver(db, id, settings, token);
    if (!delivery.failure) { result.done++; result.waitSeconds = sendGapSeconds; continue; }
    if (delivery.hold === "wait") { result.waitSeconds = 75; result.note = "Gmail asked to slow down; waiting a minute, then continuing."; continue; }
    if (delivery.hold === "daily") {
      // The real reason (how many were counted, and how many slots are kept for follow-ups due today).
      result.stop = delivery.failure + ". The rest stay in Ready to send" +
        (settings.auto_send ? " and go out automatically as slots free up." : " for the next send (or switch on automatic sending in Settings).");
      break;
    }
    result.skipped.push({ name: to_email, reason: delivery.failure });
    // The database could not claim it (not a reason specific to this email): stop and show why, instead of retrying
    // the same email hundreds of times.
    if (delivery.hold === "blocked") { result.stop = "Sending stopped: " + delivery.failure; break; }
    result.waitSeconds = sendGapSeconds;
  }
  // Only first emails are left for this button; approved follow-ups wait for their scheduled time (sent automatically).
  const [{ count }, { count: followUps }] = await Promise.all([
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "approved").eq("sequence_step", 0),
    db.from("messages").select("id", { count: "exact", head: true }).eq("status", "approved").gt("sequence_step", 0),
  ]);
  result.remaining = count ?? 0;
  if (!result.remaining && followUps) {
    result.note = `All first emails are sent. ${followUps} approved follow-up${followUps === 1 ? " goes" : "s go"} out automatically on ${followUps === 1 ? "its" : "their"} scheduled day (see Follow-ups); this button does not send them.`;
  }
  return result;
}

// ---- Clearing what you no longer need. Leads and emails tied to a sent email are always kept.
const clearedMessage = (what: string, result: { removed?: number; kept?: number } | null, keptReason: string) =>
  `Cleared ${result?.removed ?? 0} ${what}.` + (result?.kept ? ` Kept ${result.kept} ${keptReason}.` : "");

export async function clearLeads(form: FormData) {
  const db = await requireAdmin(true);
  const back = safeReturn(field(form, "return"), "/leads");
  let ids = form.getAll("ids").map(String).filter((value) => uuid.safeParse(value).success);
  if (field(form, "mode") === "all") {
    // Clear exactly the leads in the view the button was pressed on.
    if (!field(form, "return").startsWith("/leads")) return go("/leads", "Could not tell which leads to clear.", "error");
    const filters = parseLeadFilters(Object.fromEntries(new URL(field(form, "return"), "https://app.invalid").searchParams));
    const onlyIds = await batchLeadIds(db, filters.batch, filters.pick);
    ids = [];
    for (let offset = 0; offset < 10_000; offset += 1000) {
      const base = applyLeadFilters(db.from("lead_list").select("id"), filters);
      const { data, error } = await (onlyIds ? base.in("id", onlyIds) : base).order("id").range(offset, offset + 999);
      if (error) return go(back, "Could not load the leads to clear.", "error");
      ids.push(...data.map((row) => row.id));
      if (data.length < 1000) break;
    }
  }
  if (!ids.length) return go(back, "Tick at least one lead first.", "error");
  let removed = 0;
  let kept = 0;
  for (let index = 0; index < ids.length; index += 1000) {
    const { data, error } = await db.rpc("clear_leads", { ids: ids.slice(index, index + 1000) });
    if (error) return go(back, "Could not clear the leads.", "error");
    removed += (data as { removed: number }).removed;
    kept += (data as { kept: number }).kept;
  }
  const target = /[?&]batch=/.test(back) ? "/leads" : back;
  return go(target, clearedMessage(removed === 1 ? "lead" : "leads", { removed, kept }, "that were already emailed (kept as your record of who was contacted — mark them Not a fit instead)"));
}

export async function clearMessages(form: FormData) {
  const db = await requireAdmin(true);
  const mode = field(form, "mode");
  let ids = form.getAll("msgs").map(String).filter((value) => uuid.safeParse(value).success);
  if (mode === "drafts" || mode === "closed") {
    const { data, error } = await db.from("messages").select("id").in("status", mode === "drafts" ? ["draft"] : ["cancelled", "failed"]).limit(5000);
    if (error) return go("/outreach", "Could not load the emails to clear.", "error");
    ids = data.map((row) => row.id);
  }
  if (!ids.length) return go("/outreach", mode === "selected" ? "Tick at least one email first." : "Nothing to clear.", mode === "selected" ? "error" : "notice");
  const { data, error } = await db.rpc("clear_messages", { ids });
  if (error) return go("/outreach", "Could not clear the emails.", "error");
  return go("/outreach", clearedMessage("emails", data as { removed: number; kept: number }, "that were already sent"));
}

export async function clearDeals(form: FormData) {
  const db = await requireAdmin(true);
  let ids = form.getAll("deals").map(String).filter((value) => uuid.safeParse(value).success);
  if (field(form, "mode") === "lost") {
    const { data } = await db.from("deals").select("id").eq("status", "lost").limit(5000);
    ids = (data ?? []).map((row) => row.id);
  }
  if (!ids.length) return go("/pipeline", field(form, "mode") === "lost" ? "There are no lost deals to clear." : "Tick at least one deal first.", "error");
  const { data, error } = await db.rpc("clear_deals", { ids });
  if (error) return go("/pipeline", "Could not clear the deals.", "error");
  return go("/pipeline", clearedMessage("deals", data as { removed: number; kept: number }, ""));
}

// ---- Opt-outs by email: "Unsubscribe" in the subject of a reply or a new email (mail apps' Unsubscribe button
// sends one). The address goes on the do-not-contact list, its leads are marked Do not contact and any unsent
// emails to it are cancelled. Checked before every send and on "Check for replies".
async function stopEmailing(db: Db, email: string) {
  const address = email.toLowerCase();
  await db.from("suppressions").upsert({ owner_id: owner(), email: address, reason: "unsubscribed" }, { onConflict: "owner_id,email", ignoreDuplicates: true });
  const { data } = await db.from("messages").select("business_id").eq("to_email", address);
  const businesses = [...new Set((data ?? []).map((row) => row.business_id))];
  if (businesses.length) await db.from("businesses").update({ review_status: "do_not_contact" }).in("id", businesses);
  await db.from("messages").update({ status: "cancelled" }).eq("to_email", address).in("status", ["draft", "approved"]);
}

// Returns how many addresses were newly stopped, or null when Gmail could not be read (nothing is assumed then).
async function processUnsubscribes(db: Db, token: string, pages: number): Promise<number | null> {
  let requests: string[];
  try {
    requests = await inboxUnsubscribes(token, Date.now() - 60 * 86_400_000, pages);
  } catch (error) {
    console.error(JSON.stringify({ event: "unsubscribe_scan_failed", message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
    return null;
  }
  await db.from("owner_settings").update({ unsubscribes_checked_at: new Date().toISOString() }).eq("owner_id", owner());
  if (!requests.length) return 0;
  // Only people you emailed, and only once each.
  const [{ data: emailed }, { data: done }] = await Promise.all([
    db.from("messages").select("to_email").in("to_email", requests).in("status", ["sending", "sent"]),
    db.from("suppressions").select("email").in("email", requests),
  ]);
  const already = new Set((done ?? []).map((row) => row.email));
  const fresh = [...new Set((emailed ?? []).map((row) => row.to_email.toLowerCase()))].filter((email) => !already.has(email));
  for (const email of fresh) await stopEmailing(db, email);
  if (fresh.length) await notify(`🚫 ${fresh.length} unsubscribe request${fresh.length === 1 ? "" : "s"} received; they will not be emailed again.`);
  return fresh.length;
}

// Deep research (AI models searching Google) for businesses on Find businesses and for saved leads.
async function queueResearch(db: Db, placeIds: string[], businessIds: string[], back: string): Promise<never> {
  if (!placeIds.length && !businessIds.length) return go(back, "Select at least one business to research.", "error");
  const since = new Date(Date.now() - 10_000).toISOString();
  const { data: queued, error } = await db.rpc("request_research", { place_ids: placeIds, business_ids: businessIds });
  if (error) {
    console.error(JSON.stringify({ event: "research_queue_failed", code: error.code }));
    return go(back, "Could not queue the research. Please retry.", "error");
  }
  const count = Number(queued ?? 0);
  if (!count) return go(back, "Nothing to research: the selected businesses already have a confirmed website.");
  const started = await startResearchRun();
  // Follow the research live until every business has its final answer.
  redirect("/research?" + new URLSearchParams({ since, back, start: started }));
}

export async function startResearchNow(form: FormData) {
  await requireAdmin(true);
  const since = field(form, "since");
  const back = field(form, "back");
  const started = await startResearchRun();
  redirect("/research?" + new URLSearchParams({ since, back, start: started }));
}

export async function researchPlaces(form: FormData) {
  const db = await requireAdmin(true);
  const back = /^\/discover(\?[\w=&%.:+-]*)?$/.test(field(form, "return")) ? field(form, "return") : "/discover";
  const one = field(form, "research");
  const ids = (uuid.safeParse(one).success ? [one] : form.getAll("ids").map(String)).filter((value) => uuid.safeParse(value).success).slice(0, 200);
  return queueResearch(db, ids, [], back);
}

export async function researchLeads(form: FormData) {
  const db = await requireAdmin(true);
  const one = field(form, "research");
  const back = uuid.safeParse(one).success ? "/leads/" + one + "#findings" : safeReturn(field(form, "return"), "/leads");
  const ids = (uuid.safeParse(one).success ? [one] : form.getAll("ids").map(String)).filter((value) => uuid.safeParse(value).success).slice(0, 200);
  return queueResearch(db, [], ids, back);
}

// Failed emails (never accepted by Gmail) go back to the queue. Addresses that already received an email, or
// unsubscribed, are left out.
export async function retryFailed() {
  const db = await requireAdmin(true);
  const { data, error } = await db.rpc("retry_failed_messages", { ids: null });
  if (error) return go("/outreach", "Could not put the failed emails back in the queue.", "error");
  const count = Number(data ?? 0);
  return go("/outreach?status=approved", count
    ? `${count} failed email${count === 1 ? " is" : "s are"} back in the queue. Press "Send all approved" (one every 15 seconds; keep the page open).`
    : "No failed emails could be retried (their addresses already received an email or unsubscribed).");
}

// "Deep research all": every lead still to do that has never been deep-researched (up to 200 at a time).
export async function researchUnresearched() {
  const db = await requireAdmin(true);
  const { data } = await db.from("businesses").select("id").is("research_at", null).eq("stage", "prospect")
    .not("review_status", "in", "(poor_fit,do_not_contact)").limit(200);
  const form = new FormData();
  for (const row of data ?? []) form.append("ids", row.id);
  form.set("return", "/leads");
  return researchLeads(form);
}
