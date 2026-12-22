import type { SupabaseClient } from "@supabase/supabase-js";
import { decrypt } from "./crypto";
import { evidenceFor, type SavedLead } from "./evidence";
import { accessToken, asksToUnsubscribe, inboxBounces, inboxMessages, inboxUnsubscribes, threadStates, tokenProblem } from "./gmail";
import { type BusinessDetails, generateDraft } from "./outreach";
import { placesToLeadRecords, type Dataset, type Place } from "./stored";
import { sendTelegram } from "./telegram";

// Autopilot (Home → Autopilot): the parts of the pipeline the scheduled job runs on its own, besides approving and
// sending (lib/scheduler.ts). Each step does a bounded amount per run so it fits Cloudflare's free-plan limit of about
// 50 outside requests, picks up where the last run stopped, and never does the same thing twice: saved businesses
// leave "new", drafted leads have an email, checked conversations are rotated, and Telegram gets each item once.

type Db = SupabaseClient;
const plural = (count: number, word: string, many = word + "s") => `${count} ${count === 1 ? word : many}`;
const names = (list: string[]) => list.slice(0, 5).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");

// Tells you about a problem at most once every `hours` hours (the database remembers when it last did).
export async function alertOnce(db: Db, key: string, alert: string, text: string, hours = 6) {
  const { data } = await db.rpc("scheduler_alert_once", { scheduler_key: key, alert, hours });
  if (data === true) await sendTelegram(text);
}

// Find: saves new businesses (with an email, no website found) as leads while fewer than two days of your daily limit
// are waiting, and queues them for deep research (GitHub Actions researches the queue every hour).
export const findPerRun = 50;
export async function findAndSave(db: Db, key: string, perRun = findPerRun) {
  const outcome = { saved: 0, researching: 0 };
  const { data, error } = await db.rpc("scheduler_places_to_save", { scheduler_key: key, how_many: perRun });
  if (error) {
    console.error(JSON.stringify({ event: "autopilot_find_failed", message: error.message }));
    await alertOnce(db, key, "find failed", "⚠️ Autopilot could not look for new businesses this time (" + String(error.message ?? "unknown error").slice(0, 100) + "). It keeps trying.", 12);
    return outcome;
  }
  const found = data as { places: Place[]; datasets: Dataset[] } | null;
  if (!found?.places?.length) return outcome;
  const datasets = new Map(found.datasets.map((dataset) => [dataset.id, dataset]));
  const groups: Record<string, unknown>[] = [];
  const byDataset = new Map<string, Place[]>();
  for (const place of found.places) byDataset.set(place.dataset_id, [...(byDataset.get(place.dataset_id) ?? []), place]);
  for (const [datasetId, places] of byDataset) {
    const dataset = datasets.get(datasetId);
    if (!dataset) continue;
    const result = placesToLeadRecords(places, datasets);
    if (!result.records.length) continue;
    const license = `${dataset.attribution} — ${dataset.license}` + (dataset.source_timestamp ? ` (data as of ${dataset.source_timestamp.slice(0, 10)})` : "");
    groups.push({ records: result.records, total_scanned: result.scanned, invalid_rows: result.invalid, excluded_rows: result.excluded,
      source_license: license.slice(0, 200), provider_name: dataset.source });
  }
  if (!groups.length) return outcome;
  // Matched to the saved leads by the identity the import gave them (the same rule as the catalogue's).
  const identityOf = new Map(groups.flatMap((group) => (group.records as { source_id: string; identity: string }[])
    .map((record) => [record.source_id, record.identity] as const)));
  const saving = found.places.map((place) => ({ ...place, identity: identityOf.get(place.source_id) ?? place.identity }));
  const { data: savedData, error: saveError } = await db.rpc("scheduler_save_places", { scheduler_key: key, groups });
  if (saveError) {
    console.error(JSON.stringify({ event: "autopilot_save_failed", message: saveError.message }));
    await alertOnce(db, key, "save failed", "⚠️ Autopilot could not save new businesses as leads. It will try again; if this repeats, open Find businesses.");
    return outcome;
  }
  const saved = savedData as { jobs: { imported: number }[]; leads: SavedLead[] } | null;
  outcome.saved = (saved?.jobs ?? []).reduce((total, job) => total + (job.imported ?? 0), 0);
  const leads = saved?.leads ?? [];
  const { changes, contacts, checks } = evidenceFor(saving, leads);
  const { data: queued, error: evidenceError } = await db.rpc("scheduler_save_evidence", { scheduler_key: key, changes, contacts, checks,
    identities: leads.map((lead) => lead.identity) });
  if (evidenceError) console.error(JSON.stringify({ event: "autopilot_evidence_failed", message: evidenceError.message }));
  outcome.researching = Number(queued ?? 0);
  if (outcome.saved) await sendTelegram(`🔎 Autopilot saved ${plural(outcome.saved, "new business", "new businesses")} as leads.`
    + (outcome.researching ? ` ${outcome.researching} queued for deep research.` : ""));
  return outcome;
}

// Draft: writes the first email for researched, qualified leads (the same writer and checks as Draft emails). The
// drafts are then approved and sent by the other steps.
export const draftsPerRun = 8;
export async function draftAutomatically(db: Db, key: string, perRun = draftsPerRun, requestsLeft: () => number = () => Infinity,
  write: typeof generateDraft = generateDraft) {
  const outcome = { drafted: 0 };
  const { data, error } = await db.rpc("scheduler_draft_candidates", { scheduler_key: key, how_many: perRun });
  if (error) {
    console.error(JSON.stringify({ event: "autopilot_draft_failed", message: error.message }));
    await alertOnce(db, key, "draft failed", "⚠️ Autopilot could not pick leads to draft this time (" + String(error.message ?? "unknown error").slice(0, 100) + "). It keeps trying.", 12);
    return outcome;
  }
  const leads = (data ?? []) as { business_id: string; name: string; city: string; category: string; verdict: string; verified_website: string | null;
    website: string | null; verified_at: string | null; email: string; improvements: string[] | null; sender_name: string | null;
    sender_business: string | null; offer: string | null; details: BusinessDetails | null }[];
  const drafts: Record<string, unknown>[] = [];
  for (const lead of leads) {
    if (requestsLeft() < 6) break;  // the rest next run
    const draft = await write({ name: lead.name, city: lead.city, category: lead.category, verdict: lead.verdict, website: lead.verified_website,
      listedWebsite: lead.website, checkedAt: lead.verified_at, senderName: lead.sender_name ?? "", senderBusiness: lead.sender_business ?? "",
      offer: lead.offer ?? "", improvements: lead.improvements?.length ? lead.improvements : undefined, details: lead.details ?? undefined });
    drafts.push({ business_id: lead.business_id, email: lead.email, subject: draft.subject, body: draft.body, generated_by: draft.generatedBy });
  }
  if (!drafts.length) return outcome;
  const { data: saved, error: saveError } = await db.rpc("scheduler_save_drafts", { scheduler_key: key, drafts });
  if (saveError) { console.error(JSON.stringify({ event: "autopilot_draft_save_failed", message: saveError.message })); return outcome; }
  outcome.drafted = Number(saved ?? 0);
  if (outcome.drafted) await sendTelegram(`✍️ Autopilot wrote ${plural(outcome.drafted, "new email draft")}. They are approved and sent automatically.`);
  return outcome;
}

// Check emails: reads up to 100 sent conversations (least recently checked first) for replies, unsubscribes and bounces,
// and the inbox for bounce notices and unsubscribe requests. A bounced or undeliverable address is never emailed again.
export const threadsPerRun = 100;
export async function checkConversations(db: Db, key: string, perRun = threadsPerRun) {
  const outcome = { checked: 0, replied: [] as string[], unsubscribed: [] as string[], bounced: [] as string[] };
  const { data: senderRows, error } = await db.rpc("scheduler_sender", { scheduler_key: key });
  const sender = (senderRows as { gmail_address: string | null; gmail_token: string | null }[] | null)?.[0];
  if (error || !sender) return outcome;
  const { data: rows, error: rowsError } = await db.rpc("scheduler_threads_to_check", { scheduler_key: key, how_many: perRun });
  if (rowsError) { console.error(JSON.stringify({ event: "autopilot_check_failed", message: rowsError.message })); return outcome; }
  const threads = (rows ?? []) as { message_id: string; to_email: string; thread_id: string; business_name: string }[];
  if (!sender.gmail_token || !sender.gmail_address) {
    if (threads.length) await alertOnce(db, key, "gmail missing", "⚠️ Autopilot cannot check or send emails: Gmail is not connected. Connect it in Settings.", 12);
    return outcome;
  }
  let token: string;
  try {
    token = await accessToken(decrypt(sender.gmail_token));
  } catch (failure) {
    await alertOnce(db, key, "gmail login", `⚠️ Autopilot: Gmail login problem (${tokenProblem(failure).message}). Reconnect Gmail in Settings.`, 6);
    return outcome;
  }
  const results: { id: string; state: string }[] = [];
  let bounces: string[] = [];
  try {
    const states = await threadStates(token, threads.map((thread) => thread.thread_id), sender.gmail_address);
    for (const thread of threads) {
      const state = states.get(thread.thread_id);
      if (state && state !== "no_reply") results.push({ id: thread.message_id, state });
    }
    outcome.checked = threads.length;
    // The inbox of the last 3 days, matched to your sent emails by conversation and by address: replies are noticed
    // within one run, also when they arrive outside the email's conversation. Automatic replies do not count.
    const inbox = (await inboxMessages(token, Date.now() - 3 * 86_400_000, sender.gmail_address)).filter((message) => !message.auto);
    if (inbox.length) {
      const { data: answered, error: answeredError } = await db.rpc("scheduler_messages_for", { scheduler_key: key,
        thread_ids: [...new Set(inbox.map((message) => message.threadId))], addresses: [...new Set(inbox.map((message) => message.from))] });
      if (answeredError) console.error(JSON.stringify({ event: "autopilot_inbox_match_failed", message: answeredError.message }));
      for (const row of (answered ?? []) as { id: string; to_email: string; gmail_thread_id: string | null }[]) {
        const theirs = inbox.filter((message) => message.threadId === row.gmail_thread_id || message.from === row.to_email.trim().toLowerCase());
        if (!theirs.length) continue;
        const state = theirs.some((message) => asksToUnsubscribe(message.subject, message.snippet)) ? "unsubscribed" : "replied";
        const known = results.find((result) => result.id === row.id);
        if (!known) results.push({ id: row.id, state });
        else if (state === "unsubscribed") known.state = state;
      }
    }
    bounces = await inboxBounces(token, Date.now() - 14 * 86_400_000);
    for (const address of await inboxUnsubscribes(token, Date.now() - 14 * 86_400_000, 1)) {
      const { data: stopped } = await db.rpc("scheduler_stop_emailing", { scheduler_key: key, address });
      if (stopped === true) outcome.unsubscribed.push(address);
    }
  } catch (failure) {
    // Nothing is assumed from a failed read: the same conversations are read again on a later run.
    console.error(JSON.stringify({ event: "autopilot_read_failed", message: failure instanceof Error ? failure.message.slice(0, 120) : "unknown" }));
  }
  if (results.length || bounces.length) {
    const { data: recorded, error: recordError } = await db.rpc("scheduler_record_threads", { scheduler_key: key, results, bounced_addresses: bounces });
    if (recordError) console.error(JSON.stringify({ event: "autopilot_record_failed", message: recordError.message }));
    const news = (recorded ?? {}) as { replied?: string[]; unsubscribed?: string[]; bounced?: string[] };
    outcome.replied = news.replied ?? [];
    outcome.unsubscribed.push(...(news.unsubscribed ?? []));
    outcome.bounced = news.bounced ?? [];
  }
  const lines = [
    outcome.replied.length ? `💬 ${plural(outcome.replied.length, "reply", "replies")}: ${names(outcome.replied)}. Open LeadHunter → Emails → Sent to answer.` : "",
    outcome.unsubscribed.length ? `🚫 ${plural(outcome.unsubscribed.length, "unsubscribe")}: ${names(outcome.unsubscribed)}. They will not be emailed again.` : "",
    outcome.bounced.length ? `📭 ${plural(outcome.bounced.length, "address", "addresses")} bounced or could not be delivered: ${names(outcome.bounced)}. `
      + "They will not be emailed again, and their follow-ups are cancelled." : "",
  ].filter(Boolean);
  if (lines.length) await sendTelegram(lines.join("\n"));
  return outcome;
}

// Once a day: what Autopilot did in the last 24 hours and what is waiting.
export async function dailySummary(db: Db, key: string) {
  const { data } = await db.rpc("scheduler_autopilot_summary", { scheduler_key: key });
  const s = data as Record<string, number> | null;
  if (!s) return false;
  await sendTelegram([
    "🤖 Autopilot, last 24 hours:",
    `• ${plural(s.saved, "business", "businesses")} saved, ${s.researched} researched`,
    `• ${plural(s.drafted, "email")} drafted, ${s.approved} approved`,
    `• ${s.first_sent} new emails and ${s.followups_sent} follow-ups sent (daily limit ${s.daily_limit})`,
    `• ${plural(s.replies, "reply", "replies")}, ${s.stopped} addresses stopped (bounced, undeliverable or unsubscribed)`,
    `Waiting: ${s.ready} ready to send, ${s.followups_ready} follow-ups ready, ${s.drafts_waiting} drafts.`,
  ].join("\n"));
  return true;
}
