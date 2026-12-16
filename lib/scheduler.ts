import { createHash, createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { decrypt } from "./crypto";
import { GmailError, accessToken, appIdHeader, tokenProblem, findSentWithId, inboxUnsubscribes, isDailyLimit, isRateLimit, messageHeaders, messageHeadersMany, sendEmail, threadState, threadStates } from "./gmail";
import { closingLine, complianceFooter, formatEmailBody, htmlEmail } from "./outreach";
import { supabaseKey, supabaseUrl } from "./env";
import { sendTelegram } from "./telegram";
import { followUpDraft } from "./followups";
import { classifyFailure, refusedForGood, settleStuck, type Stuck } from "./sending";
import { checkEligibility } from "./eligibility";
import { checkConversations, dailySummary, draftAutomatically, draftsPerRun, findAndSave } from "./autopilot";

// The scheduled job (Cloudflare's timer) has no signed-in user. It identifies itself with this key, derived from
// LEADHUNTER_SECRET: only the app can make it, and the database keeps only its hash (registered by you in Settings).
export function schedulerKey() {
  const secret = process.env.LEADHUNTER_SECRET ?? "";
  if (secret.length < 32) throw new Error("LEADHUNTER_SECRET must be set to at least 32 characters.");
  return createHmac("sha256", secret).update("leadhunter-scheduler-v1").digest("hex");
}
export const schedulerKeyHash = () => createHash("sha256").update(schedulerKey()).digest("hex");

// Cloudflare's free plan allows about 50 outside requests (database and Gmail calls) per run. A run counts them, and the
// sending loops leave what does not fit for the next run instead of failing midway. Outside a run: no limit.
const requestLimit = 47;
let requestsUsed: number | null = null;
export const requestsLeft = () => requestsUsed === null ? Infinity : requestLimit - requestsUsed;
async function counted<T>(work: () => Promise<T>) {
  const original = globalThis.fetch;
  requestsUsed = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => { requestsUsed = (requestsUsed ?? 0) + 1; return original(...args); }) as typeof fetch;
  try { return await work(); } finally { globalThis.fetch = original; requestsUsed = null; }
}

const jobClient = () => createClient(supabaseUrl(), supabaseKey(), { auth: { persistSession: false, autoRefreshToken: false } });

type Version = { id?: string; tag?: string; timestamp?: string } | undefined;

// One scheduled run. Stage 1 of follow-ups: record that the job ran (which deployed version, how long it took) and,
// when you asked for one in Settings, run the Gmail test. It sends nothing else and changes nothing else.
export async function runScheduledJob(cron: string, version: Version, source: "cloudflare" | "github" = "cloudflare", scheduledTime?: number) {
  return scheduledTime === undefined ? runJob(cron, version, source) : counted(() => runJob(cron, version, source, scheduledTime));
}

export const slots = ["prepare", "followups", "first", "check", "build"] as const;
export const slotAt = (scheduledTime: number) => slots[Math.floor(new Date(scheduledTime).getUTCMinutes() / 3) % slots.length];

async function runJob(cron: string, version: Version, source: "cloudflare" | "github", scheduledTime?: number) {
  const started = Date.now();
  const db = jobClient();
  let key: string;
  try {
    key = schedulerKey();
  } catch (error) {
    console.error(JSON.stringify({ event: "scheduler_no_secret", message: (error as Error).message }));
    return;
  }
  const versionText = version?.id ? `${version.id.slice(0, 8)}${version.timestamp ? " deployed " + version.timestamp : ""}` : "unknown";
  const { data, error } = await db.rpc("scheduler_heartbeat", { scheduler_key: key, source, cron, version: versionText,
    details: { started_at: new Date(started).toISOString() } });
  if (error) {
    // Most likely the scheduler is not connected yet (Settings → Background work → Connect scheduler).
    console.error(JSON.stringify({ event: "scheduler_heartbeat_failed", message: error.message }));
    return;
  }
  // Runs every 3 minutes, taking turns so each run stays inside Cloudflare's free-plan limit of about 50 outside
  // requests; each step comes round every 15 minutes: preparing and approving (:00, :15...), follow-ups (:03, :18...),
  // first emails (:06, :21...), checking replies and bounces (:09, :24...), finding and drafting (:12, :27...).
  // Without a scheduled time (a manual run), everything runs.
  const slot = scheduledTime === undefined ? "all" : slotAt(scheduledTime);
  // One step failing (a database or Gmail error) never stops the others.
  const step = async (name: string, work: () => Promise<unknown>) => {
    try { await work(); } catch (failure) {
      console.error(JSON.stringify({ event: "scheduler_step_failed", step: name, message: failure instanceof Error ? failure.message.slice(0, 200) : "unknown" }));
    }
  };
  if ((data as { gmail_test_waiting?: boolean } | null)?.gmail_test_waiting) await step("gmail test", () => gmailTest(db, key));
  if (slot === "all" || slot === "followups") await step("follow-ups", () => sendDueFollowUps(db, key));
  if (slot === "all" || slot === "first") await step("first emails", () => sendFirstEmailsAutomatically(db, key));
  if (slot === "all" || slot === "prepare") {
    await step("prepare follow-ups", () => prepareFollowUps(db, key));
    await step("approve", () => approveDraftsAutomatically(db, key));
  }
  if (slot === "all" || slot === "check") {
    await step("check conversations", () => checkConversations(db, key));
    await step("daily summary", () => dailySummary(db, key));
  }
  if (slot === "all" || slot === "build") {
    await step("find", () => findAndSave(db, key));
    await step("draft", () => draftAutomatically(db, key, draftsPerRun, requestsLeft));
  }
  console.log(JSON.stringify({ event: "scheduler_ran", cron, slot, ms: Date.now() - started }));
}

// The Gmail test, run from the scheduled job: refresh the Gmail login, read one conversation (read-only), send one
// email to your own address, and confirm the app can find that email again in your Sent folder by its own label
// (needed later to check, without resending, whether an email whose result was not recorded actually went out).
// The first test (Nov 24) showed Gmail replaces the Message-ID the app chooses, so the label is what is relied on.
async function gmailTest(db: ReturnType<typeof jobClient>, key: string) {
  const { data, error } = await db.rpc("scheduler_gmail_test_start", { scheduler_key: key });
  const test = (data as { test_id: string; gmail_address: string | null; gmail_token: string | null; sample_thread: string | null }[] | null)?.[0];
  if (error || !test) return;
  const steps: Record<string, unknown> = {};
  const timed = async <T>(name: string, work: () => Promise<T>) => {
    const begin = Date.now();
    try {
      const value = await work();
      steps[name] = { ok: true, ms: Date.now() - begin };
      return value;
    } catch (failure) {
      steps[name] = { ok: false, ms: Date.now() - begin, error: (failure instanceof Error ? failure.message : String(failure)).slice(0, 300) };
      throw failure;
    }
  };
  let passed = false;
  try {
    if (!test.gmail_address || !test.gmail_token) throw new Error("Gmail is not connected in Settings.");
    const refresh = await timed("decrypt_login", async () => decrypt(test.gmail_token!));
    const token = await timed("refresh_login", () => accessToken(refresh));
    if (test.sample_thread) {
      steps.read_state = await timed("read_conversation", () => threadState(token, test.sample_thread!, test.gmail_address!));
    } else {
      steps.read_conversation = { ok: true, skipped: "no sent email to read yet" };
    }
    const appId = "test-" + randomUUID();
    const before = Date.now();
    const sent = await timed("send_to_yourself", () => sendEmail(token, {
      from: test.gmail_address!, fromName: "LeadHunter test", to: test.gmail_address!,
      subject: "LeadHunter scheduler test (please ignore)",
      body: "This is an automatic test from LeadHunter's scheduled job. It was sent only to you. You can delete it.",
      headers: { [appIdHeader]: appId },
    }));
    const kept = await timed("read_back_label", () => messageHeaders(token, sent.id, [appIdHeader]));
    // Gmail's search can take a few seconds to include a brand-new email: look up to three times.
    const found = await timed("find_in_sent_by_label", async () => {
      for (let attempt = 0; ; attempt++) {
        const ids = await findSentWithId(token, test.gmail_address!, before, appId);
        if (ids.length || attempt === 2) return ids;
        await new Promise((resolve) => setTimeout(resolve, 4000));
      }
    });
    steps.label_kept = kept[appIdHeader] === appId;
    steps.found_in_sent_by_label = found.length === 1 && found[0] === sent.id;
    passed = steps.label_kept === true && steps.found_in_sent_by_label === true;
  } catch {
    passed = false;
  }
  await db.rpc("scheduler_gmail_test_finish", { scheduler_key: key, test_id: test.test_id, passed, result: steps });
  await sendTelegram(passed ? "✅ LeadHunter scheduler test passed: Gmail works from the scheduled job (test email sent to yourself)."
    : "⚠️ LeadHunter scheduler test failed. Open Settings → Background work to see which step failed.");
}

// Follow-ups, stage 3: while follow-ups are switched on, prepares those due in the next 3 days as drafts for you to
// approve (never sends), and once a day from 8 AM US Eastern sends a Telegram summary of what needs you.
export async function prepareFollowUps(db: ReturnType<typeof jobClient>, key: string, random: () => number = Math.random) {
  const { data, error } = await db.rpc("scheduler_followups_to_prepare", { scheduler_key: key });
  if (error) { console.error(JSON.stringify({ event: "followups_prepare_failed", message: error.message })); return { prepared: 0 }; }
  let prepared = 0;
  for (const row of (data ?? []) as { followup_id: string; step: number; business_name: string; root_subject: string; sender_name: string | null;
    sender_business: string | null }[]) {
    const draft = followUpDraft({ step: row.step === 2 ? 2 : 1, businessName: row.business_name, rootSubject: row.root_subject,
      senderName: row.sender_name ?? "", senderBusiness: row.sender_business ?? "" }, random);
    const { data: saved } = await db.rpc("scheduler_save_followup_draft", { scheduler_key: key, target: row.followup_id,
      draft_subject: draft.subject, draft_body: draft.body });
    if (saved) prepared++;
  }
  const { data: summary } = await db.rpc("scheduler_followups_summary", { scheduler_key: key });
  const counts = summary as { waiting_approval: number; approved: number; held: number; due_today: number; needs_location: number } | null;
  if (counts && (counts.waiting_approval || counts.held || counts.due_today || counts.needs_location)) {
    await sendTelegram(["📅 Follow-ups today (US Eastern morning):",
      counts.waiting_approval ? `• ${counts.waiting_approval} draft${counts.waiting_approval === 1 ? "" : "s"} waiting for your approval (Emails → Drafts)` : "",
      counts.due_today ? `• ${counts.due_today} due today` : "",
      counts.held ? `• ${counts.held} held (location or holiday data missing): see Follow-ups` : "",
      counts.needs_location ? `• ${counts.needs_location} contacted lead${counts.needs_location === 1 ? "" : "s"} need their location confirmed` : "",
    ].filter(Boolean).join("\n"));
  }
  return { prepared };
}

type DueFollowUp = { followup_id: string; message_id: string; step: number; to_email: string; subject: string; body: string;
  unsubscribe_token: string; root_message_id: string; root_thread: string | null; root_gmail_message: string | null; website_verdict: string;
  business_name: string; mode: "dry_run" | "live" | "off"; gmail_address: string | null; gmail_token: string | null;
  sender_name: string; sender_business: string; postal_address: string };

// Follow-ups, stage 4: sends approved follow-ups in their window (up to `followUpsPerRun` per run). In dry-run mode it
// records what it would send and sends nothing. A check that cannot be done postpones; an unknown result is never resent.
// Cloudflare's free plan allows about 50 outside requests per run, so everything except the emails themselves is done
// in bulk: one Gmail request reads every conversation, one reads the first emails' Message-IDs, one database call
// claims them all, and results are recorded 10 at a time.
export const followUpsPerRun = 30;
export async function sendDueFollowUps(db: ReturnType<typeof jobClient>, key: string, options: { perRun?: number; gapMs?: number } = {}) {
  const outcome = { sent: 0, dryRun: 0, postponed: 0, cancelled: 0, failed: 0, unresolved: 0 };
  const { data, error } = await db.rpc("scheduler_followups_due", { scheduler_key: key, how_many: options.perRun ?? followUpsPerRun });
  if (error) { console.error(JSON.stringify({ event: "followups_due_failed", message: error.message })); return outcome; }
  const due = (data ?? []) as DueFollowUp[];
  const { data: open } = await db.rpc("scheduler_unresolved_followups", { scheduler_key: key });
  const unresolved = (open ?? []) as { followup_id: string; to_email: string; label: string; claimed_at: string }[];
  if (!due.length && !unresolved.length) return outcome;

  const postponeAll = async (ids: string[], why: string) => {
    if (!ids.length) return;
    outcome.postponed += ids.length;
    await db.rpc("scheduler_postpone_followups", { scheduler_key: key, targets: ids, why });
  };
  // The Gmail login (the same for every follow-up of this run).
  let token = "";
  let gmailAddress = "";
  try {
    const { data: login } = await db.rpc("scheduler_gmail_login", { scheduler_key: key });
    const settings = (login as { gmail_address: string | null; gmail_token: string | null }[] | null)?.[0];
    if (!settings?.gmail_token || !settings.gmail_address) throw new Error("Gmail is not connected");
    gmailAddress = settings.gmail_address;
    token = await accessToken(decrypt(settings.gmail_token));
  } catch (failure) {
    const why = tokenProblem(failure).message;
    await postponeAll(due.map((item) => item.followup_id), why);
    if (due.length) await sendTelegram("⚠️ Follow-ups postponed: " + why + ".");
    return outcome;
  }

  // Results not recorded earlier: looked up in Sent by the app's label; never resent (2 a run while others are due).
  for (const item of due.length ? unresolved.slice(0, 2) : unresolved) {
    const claimed = Date.parse(item.claimed_at);
    try {
      const found = await findSentWithId(token, item.to_email, claimed - 5 * 60_000, item.label);
      if (found.length) {
        await db.rpc("scheduler_finish_followup", { scheduler_key: key, target: item.followup_id, result: "delivered", gmail_message: found[0], gmail_thread: null, failure: null });
      } else if (Date.now() - claimed > 15 * 60_000) {
        outcome.unresolved++;
        await db.rpc("scheduler_followup_needs_decision", { scheduler_key: key, target: item.followup_id });
        await sendTelegram(`⚠️ A follow-up to ${item.to_email} may or may not have been sent (its result was not recorded and it is not in Sent yet). `
          + "It will not be resent automatically: check Gmail, then confirm it on the Follow-ups page.");
      }
    } catch { /* Gmail could not be read: try again next run */ }
  }
  if (!due.length) return outcome;

  // Unsubscribe requests in the inbox (a failed check postpones: never assume nobody unsubscribed).
  let optedOut: Set<string>;
  try {
    optedOut = new Set(await inboxUnsubscribes(token, Date.now() - 60 * 86_400_000, 1));
  } catch {
    await postponeAll(due.map((item) => item.followup_id), "Gmail could not be checked for unsubscribe requests");
    return outcome;
  }

  // Every conversation in one request: a reply, bounce or unsubscribe ends the follow-ups. A failed read postpones.
  let states = new Map<string, string>();
  const threads = [...new Set(due.map((item) => item.root_thread).filter((thread): thread is string => Boolean(thread)))];
  try {
    states = await threadStates(token, threads, gmailAddress);
  } catch {
    await postponeAll(due.filter((item) => item.root_thread).map((item) => item.followup_id), "Gmail could not be checked for a reply");
    states = new Map();
  }
  const ready: DueFollowUp[] = [];
  const noThread: string[] = [];
  const unchecked: string[] = [];
  for (const item of due) {
    if (optedOut.has(item.to_email.toLowerCase())) {
      await db.rpc("scheduler_record_thread_state", { scheduler_key: key, target_root: item.root_message_id, state: "unsubscribed" });
      outcome.cancelled++;
      continue;
    }
    if (!item.root_thread) { noThread.push(item.followup_id); continue; }
    const state = states.get(item.root_thread);
    if (!state) { if (threads.length && states.size) unchecked.push(item.followup_id); continue; }
    if (state !== "no_reply") {
      if (requestsLeft() < 40) continue;  // recorded on a later run: keep requests for sending
      await db.rpc("scheduler_record_thread_state", { scheduler_key: key, target_root: item.root_message_id, state });
      outcome.cancelled++;
      continue;
    }
    ready.push(item);
  }
  await postponeAll(noThread, "the first email's Gmail conversation is unknown");
  await postponeAll(unchecked, "Gmail could not be checked for a reply");
  if (!ready.length) return outcome;

  // One locked check per follow-up, all in one call.
  const live = ready.filter((item) => item.mode === "live");
  const dry = ready.filter((item) => item.mode !== "live");
  const claims = new Map<string, { outcome: string; label: string | null }>();
  for (const [group, dryRun] of [[live, false], [dry, true]] as const) {
    if (!group.length) continue;
    const { data: claimed, error: claimError } = await db.rpc("scheduler_claim_followups", { scheduler_key: key,
      targets: group.map((item) => item.followup_id), dry_run: dryRun });
    if (claimError) { await postponeAll(group.map((item) => item.followup_id), "the final check could not be done"); continue; }
    for (const row of (claimed ?? []) as { followup_id: string; outcome: string; label: string | null }[]) claims.set(row.followup_id, row);
  }
  const toSend = ready.filter((item) => {
    const claim = claims.get(item.followup_id);
    if (claim?.outcome === "dry_run") outcome.dryRun++;
    return claim?.outcome === "claimed" && claim.label;
  });
  if (!toSend.length) return outcome;

  // The first emails' Message-IDs (so each follow-up is a proper reply), in one request.
  const roots = [...new Set(toSend.map((item) => item.root_gmail_message).filter((id): id is string => Boolean(id)))];
  const rootHeaders = await messageHeadersMany(token, roots, ["Message-ID"]).catch(() => new Map<string, Record<string, string>>());

  // Live: a reply in the first email's conversation, laid out and closed like every email, with the app's label.
  // Results are recorded 10 at a time; one not recorded (the run stopped) is found in Sent by its label next run.
  let results: Record<string, unknown>[] = [];
  const record = async () => {
    if (!results.length) return;
    await db.rpc("scheduler_finish_followups", { scheduler_key: key, results });
    results = [];
  };
  const gap = options.gapMs ?? 6_000;
  let stop: boolean | string = false;
  for (const [index, item] of toSend.entries()) {
    const label = claims.get(item.followup_id)!.label!;
    if (!stop && requestsLeft() < 6) stop = "Left for the next run (this run reached Cloudflare's request limit)";
    if (stop) {
      results.push({ target: item.followup_id, result: "retry", failure: stop === true ? "Gmail asked to slow down: tried again next run" : stop });
      outcome.postponed++;
      continue;
    }
    if (index && gap) await new Promise((resolve) => setTimeout(resolve, gap));
    const replyTo = item.root_gmail_message ? rootHeaders.get(item.root_gmail_message)?.["Message-ID"] ?? "" : "";
    const sender = { senderName: item.sender_name, businessName: item.sender_business, postalAddress: item.postal_address };
    const line = closingLine(item.website_verdict ?? "", item.message_id);
    const body = formatEmailBody(item.body);
    try {
      const sent = await sendEmail(token, {
        from: gmailAddress, fromName: item.sender_name + (item.sender_business ? " — " + item.sender_business : ""), to: item.to_email,
        subject: item.subject, body: body + complianceFooter(sender, line),
        html: htmlEmail(body, { ...sender, email: gmailAddress }, line), threadId: item.root_thread ?? undefined,
        headers: { [appIdHeader]: label, ...(replyTo ? { "In-Reply-To": replyTo, References: replyTo } : {}) },
      });
      results.push({ target: item.followup_id, result: "delivered", gmail_message: sent.id, gmail_thread: sent.threadId });
      outcome.sent++;
    } catch (failure) {
      const reason = (failure instanceof Error ? failure.message : "Delivery failed").slice(0, 300);
      if (isRateLimit(failure) || isDailyLimit(failure)) {
        // Nothing was sent: this one and the rest of the run go back to approved, tried again next run.
        results.push({ target: item.followup_id, result: "retry", failure: "Gmail asked to slow down: " + reason });
        outcome.postponed++;
        stop = true;
      } else if (failure instanceof GmailError && (failure.status === 401 || failure.status === 403)) {
        results.push({ target: item.followup_id, result: "retry", failure: "Gmail login problem: " + reason });
        outcome.postponed++;
        stop = true;
        await sendTelegram("⚠️ A follow-up could not be sent because of a Gmail login problem. Reconnect Gmail in Settings.");
      } else if (failure instanceof GmailError && failure.status >= 400 && failure.status < 500) {
        // Gmail clearly refused it (nothing was sent): recorded, not retried.
        results.push({ target: item.followup_id, result: "failed", failure: reason });
        outcome.failed++;
        await sendTelegram(`⚠️ Gmail refused a follow-up to ${item.business_name}: ${reason}`);
      }
      // Anything else (connection cut, timeout): the result is unknown, so it stays "sending" and is looked up in Sent
      // on the next run by its label. It is never sent again automatically.
    }
    if (results.length >= 10) await record();
  }
  await record();
  if (outcome.sent) await sendTelegram(`📨 ${outcome.sent} follow-up${outcome.sent === 1 ? "" : "s"} sent.`);
  return outcome;
}

// Automatic sending of approved first emails ("Send automatically" in Settings): up to your per-run number (Settings,
// 1–30) each time, oldest approval first, never past your daily limit (the database counts it, keeping the slots of
// follow-ups due today). As with follow-ups, everything except the emails themselves is done in bulk, so 30 emails fit
// in one run of Cloudflare's free plan. First emails whose result was not recorded are looked up in Gmail Sent first and
// never sent twice.
export const autoSendPerRun = 30;
export async function sendFirstEmailsAutomatically(db: ReturnType<typeof jobClient>, key: string,
  options: { perRun?: number; gapMs?: number; send?: typeof sendEmail } = {}) {
  const outcome = { sent: 0, refused: 0, failed: 0, settled: 0, stoppedBy: "" };
  const { data: senderRows, error } = await db.rpc("scheduler_sender", { scheduler_key: key });
  if (error) { console.error(JSON.stringify({ event: "auto_send_failed", message: error.message })); return outcome; }
  const sender = (senderRows as { gmail_address: string | null; gmail_token: string | null; sender_name: string | null; business_name: string | null;
    postal_address: string | null; auto_send: boolean }[] | null)?.[0];
  if (!sender?.auto_send) return outcome;
  const { data: stuckRows } = await db.rpc("scheduler_stuck_first_emails", { scheduler_key: key });
  const stuck = ((stuckRows ?? []) as Stuck[]).slice(0, 2);  // each lookup costs Gmail requests: a few per run
  const { data: dueRows } = await db.rpc("scheduler_first_emails", { scheduler_key: key, how_many: options.perRun ?? autoSendPerRun });
  const due = (dueRows ?? []) as { message_id: string; to_email: string; website_verdict: string | null }[];
  if (!stuck.length && !due.length) return outcome;
  if (!sender.gmail_token || !sender.gmail_address || !sender.sender_name || !sender.postal_address) {
    outcome.stoppedBy = "Gmail or your sender details (name, postal address) are not set in Settings";
    return outcome;
  }
  let token: string;
  try {
    token = await accessToken(decrypt(sender.gmail_token));
  } catch (failure) {
    outcome.stoppedBy = tokenProblem(failure).message;
    console.error(JSON.stringify({ event: "auto_send_login_failed", message: outcome.stoppedBy }));
    return outcome;
  }
  outcome.settled = await settleStuck(stuck, token, (id, gmailMessage, gmailThread) =>
    db.rpc("scheduler_settle_first_email", { scheduler_key: key, message_id: id, gmail_message: gmailMessage, gmail_thread: gmailThread }));
  if (!due.length) return outcome;

  // Unsubscribe requests in the inbox first (a failed check sends nothing this run: never assume nobody unsubscribed).
  try {
    for (const address of await inboxUnsubscribes(token, Date.now() - 60 * 86_400_000, 1)) {
      await db.rpc("scheduler_stop_emailing", { scheduler_key: key, address });
    }
  } catch {
    outcome.stoppedBy = "Gmail could not be checked for unsubscribe requests";
    return outcome;
  }

  // Every email's final check in one call.
  const { data: claimRows, error: claimError } = await db.rpc("scheduler_claim_messages", { scheduler_key: key, targets: due.map((item) => item.message_id) });
  if (claimError) { outcome.stoppedBy = "the final check could not be done: " + claimError.message; return outcome; }
  const claims = (claimRows ?? []) as { message_id: string; to_email: string | null; subject: string | null; body: string | null; label: string | null;
    failure: string | null }[];
  const verdicts = new Map(due.map((item) => [item.message_id, item.website_verdict ?? ""]));
  for (const claim of claims.filter((row) => row.failure)) {
    // Refused for good: the database already took it out of the queue.
    if (refusedForGood(claim.failure!)) outcome.refused++;
    else if (!outcome.stoppedBy) outcome.stoppedBy = claim.failure!;
  }

  const details = { senderName: sender.sender_name, businessName: sender.business_name ?? "", postalAddress: sender.postal_address };
  const send = options.send ?? sendEmail;
  const gap = options.gapMs ?? 6_000;
  let results: Record<string, unknown>[] = [];
  const record = async () => {
    if (!results.length) return;
    await db.rpc("scheduler_finish_messages", { scheduler_key: key, results });
    results = [];
  };
  let stop = "";
  let sentBefore = false;
  for (const claim of claims.filter((row) => !row.failure && row.to_email)) {
    if (!stop && requestsLeft() < 6) stop = "Left for the next run (this run reached Cloudflare's request limit)";
    if (stop) { results.push({ id: claim.message_id, outcome: "retry", failure: stop }); continue; }
    if (sentBefore && gap) await new Promise((resolve) => setTimeout(resolve, gap));
    sentBefore = true;
    const line = closingLine(verdicts.get(claim.message_id) ?? "", claim.message_id);
    const body = formatEmailBody(claim.body ?? "");
    try {
      const sent = await send(token, {
        from: sender.gmail_address, fromName: sender.sender_name + (sender.business_name ? " — " + sender.business_name : ""),
        to: claim.to_email!, subject: claim.subject ?? "", body: body + complianceFooter(details, line),
        html: htmlEmail(body, { ...details, email: sender.gmail_address }, line),
        headers: claim.label ? { [appIdHeader]: claim.label } : undefined,
      });
      results.push({ id: claim.message_id, outcome: "delivered", gmail_message: sent.id, gmail_thread: sent.threadId });
      outcome.sent++;
    } catch (failure) {
      const reason = (failure instanceof Error ? failure.message : "Delivery failed").slice(0, 500);
      const kind = classifyFailure(failure);
      if (kind === "failed") { results.push({ id: claim.message_id, outcome: "failed", failure: reason }); outcome.failed++; }
      else if (kind !== "unknown") {
        // Nothing was sent: this one and the rest of this run go back in the queue.
        results.push({ id: claim.message_id, outcome: "retry", failure: reason });
        stop = reason;
        outcome.stoppedBy = reason;
        if (kind === "login") await sendTelegram("⚠️ Automatic sending paused: Gmail login problem. Reconnect Gmail in Settings.");
      }
      // unknown: it stays "sending" and is looked up in Gmail Sent by its label later; never resent.
    }
    if (results.length >= 10) await record();
  }
  await record();
  if (outcome.sent) await sendTelegram(`📤 ${outcome.sent} approved email${outcome.sent === 1 ? "" : "s"} sent automatically.`);
  console.log(JSON.stringify({ event: "auto_send", ...outcome }));
  return outcome;
}

// Automatic approval ("Approve automatically" in Settings): drafts (first emails and follow-ups) are approved with the
// same checks as "Confirm & approve all drafts" — in the UK a business not marked as a sole trader or partnership counts
// as a limited company, and in Canada and Australia the address counts as published by the business. Every other check
// applies; a draft that fails one stays a draft for you. Two database calls for up to 300 drafts.
export async function approveDraftsAutomatically(db: ReturnType<typeof jobClient>, key: string) {
  const outcome = { approved: 0, kept: 0 };
  const { data, error } = await db.rpc("scheduler_drafts_to_approve", { scheduler_key: key, how_many: 300 });
  if (error) { console.error(JSON.stringify({ event: "auto_approve_failed", message: error.message })); return outcome; }
  const rows = (data ?? []) as { message_id: string; sequence_step: number; country: string; review_status: string; website_verdict: string;
    entity_type: string; contact_status: string | null; contact_source: string | null; contact_no_marketing: boolean | null; suppressed: boolean;
    confirmed_website: string | null; conflict: string | null; sender_name: string | null; sender_business: string | null; postal_address: string | null }[];
  if (!rows.length) return outcome;
  const checkedAt = new Date().toISOString();
  const decisions: { id: string; eligibility: Record<string, unknown> }[] = [];
  for (const row of rows) {
    const published = ["CA", "AU"].includes(row.country);
    const result = checkEligibility({ confirmedWebsite: row.confirmed_website, country: row.country, reviewStatus: row.review_status,
      websiteVerdict: row.website_verdict, entityType: row.entity_type === "unknown" ? "corporate" : row.entity_type,
      contact: row.contact_status ? { status: row.contact_status, source: row.contact_source ?? "", noMarketingNotice: Boolean(row.contact_no_marketing) } : null,
      suppressed: row.suppressed, confirmedPublication: published,
      sender: { senderName: row.sender_name ?? "", businessName: row.sender_business ?? "", postalAddress: row.postal_address ?? "" } });
    if (!result.eligible || row.conflict) { outcome.kept++; continue; }
    decisions.push({ id: row.message_id, eligibility: { ...result, checked_at: checkedAt, auto_approved: true,
      confirmed_in_bulk: row.country === "GB" ? "limited company" : published ? "address published" : true } });
  }
  if (decisions.length) {
    const { data: approved } = await db.rpc("scheduler_approve_drafts", { scheduler_key: key, decisions });
    outcome.approved = Number(approved ?? 0);
  }
  if (outcome.approved) await sendTelegram(`✅ ${outcome.approved} draft${outcome.approved === 1 ? "" : "s"} approved automatically.`
    + (outcome.kept ? ` ${outcome.kept} kept as drafts (they fail a check: open Emails → Drafts to see why).` : ""));
  return outcome;
}
