import { createHash, createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { decrypt } from "./crypto";
import { GmailError, accessToken, appIdHeader, tokenProblem, findSentWithId, inboxUnsubscribes, isDailyLimit, isRateLimit, messageHeaders, sendEmail, threadState } from "./gmail";
import { closingLine, complianceFooter, formatEmailBody, htmlEmail } from "./outreach";
import { supabaseKey, supabaseUrl } from "./env";
import { sendTelegram } from "./telegram";
import { followUpDraft } from "./followups";
import { sendFirstEmail, settleStuck, type SendSteps, type Stuck } from "./sending";

// The scheduled job (Cloudflare's timer) has no signed-in user. It identifies itself with this key, derived from
// LEADHUNTER_SECRET: only the app can make it, and the database keeps only its hash (registered by you in Settings).
export function schedulerKey() {
  const secret = process.env.LEADHUNTER_SECRET ?? "";
  if (secret.length < 32) throw new Error("LEADHUNTER_SECRET must be set to at least 32 characters.");
  return createHmac("sha256", secret).update("leadhunter-scheduler-v1").digest("hex");
}
export const schedulerKeyHash = () => createHash("sha256").update(schedulerKey()).digest("hex");

const jobClient = () => createClient(supabaseUrl(), supabaseKey(), { auth: { persistSession: false, autoRefreshToken: false } });

type Version = { id?: string; tag?: string; timestamp?: string } | undefined;

// One scheduled run. Stage 1 of follow-ups: record that the job ran (which deployed version, how long it took) and,
// when you asked for one in Settings, run the Gmail test. It sends nothing else and changes nothing else.
export async function runScheduledJob(cron: string, version: Version, source: "cloudflare" | "github" = "cloudflare") {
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
  if ((data as { gmail_test_waiting?: boolean } | null)?.gmail_test_waiting) await gmailTest(db, key);
  await sendDueFollowUps(db, key);
  await sendFirstEmailsAutomatically(db, key);
  await prepareFollowUps(db, key);
  console.log(JSON.stringify({ event: "scheduler_ran", cron, ms: Date.now() - started }));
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

// Follow-ups, stage 4: sends approved follow-ups in their window (at most 2 per run). In dry-run mode it records what it
// would send and sends nothing. A check that cannot be done postpones; an unknown result is never resent.
export async function sendDueFollowUps(db: ReturnType<typeof jobClient>, key: string) {
  const outcome = { sent: 0, dryRun: 0, postponed: 0, cancelled: 0, failed: 0, unresolved: 0 };
  const { data, error } = await db.rpc("scheduler_followups_due", { scheduler_key: key });
  if (error) { console.error(JSON.stringify({ event: "followups_due_failed", message: error.message })); return outcome; }
  const due = (data ?? []) as DueFollowUp[];
  const { data: open } = await db.rpc("scheduler_unresolved_followups", { scheduler_key: key });
  const unresolved = (open ?? []) as { followup_id: string; to_email: string; label: string; claimed_at: string }[];
  if (!due.length && !unresolved.length) return outcome;

  const postpone = async (id: string, why: string) => {
    outcome.postponed++;
    await db.rpc("scheduler_postpone_followup", { scheduler_key: key, target: id, why });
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
    for (const item of due) await postpone(item.followup_id, why);
    if (due.length) await sendTelegram("⚠️ Follow-ups postponed: " + why + ".");
    return outcome;
  }

  // Results not recorded earlier: looked up in Sent by the app's label; never resent.
  for (const item of unresolved) {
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
    for (const item of due) await postpone(item.followup_id, "Gmail could not be checked for unsubscribe requests");
    return outcome;
  }

  for (const item of due) {
    if (optedOut.has(item.to_email.toLowerCase())) {
      await db.rpc("scheduler_record_thread_state", { scheduler_key: key, target_root: item.root_message_id, state: "unsubscribed" });
      outcome.cancelled++;
      continue;
    }
    // Their conversation: a reply, bounce or unsubscribe ends the follow-ups. A failed read postpones.
    if (!item.root_thread) { await postpone(item.followup_id, "the first email's Gmail conversation is unknown"); continue; }
    let state: string;
    try {
      state = await threadState(token, item.root_thread, gmailAddress);
    } catch {
      await postpone(item.followup_id, "Gmail could not be checked for a reply");
      continue;
    }
    if (state !== "no_reply") {
      await db.rpc("scheduler_record_thread_state", { scheduler_key: key, target_root: item.root_message_id, state });
      outcome.cancelled++;
      continue;
    }
    const { data: claim, error: claimError } = await db.rpc("scheduler_claim_followup", { scheduler_key: key, target: item.followup_id,
      dry_run: item.mode !== "live" });
    const decision = (claim as { outcome: string; label: string | null; detail: string | null }[] | null)?.[0];
    if (claimError || !decision) { await postpone(item.followup_id, "the final check could not be done"); continue; }
    if (decision.outcome === "dry_run") { outcome.dryRun++; continue; }
    if (decision.outcome !== "claimed" || !decision.label) continue;

    // Live: a reply in the first email's conversation, laid out and closed like every email, with the app's label.
    let replyTo = "";
    if (item.root_gmail_message) {
      replyTo = (await messageHeaders(token, item.root_gmail_message, ["Message-ID"]).catch(() => ({} as Record<string, string>)))["Message-ID"] ?? "";
    }
    const sender = { senderName: item.sender_name, businessName: item.sender_business, postalAddress: item.postal_address };
    const line = closingLine(item.website_verdict ?? "", item.message_id);
    const body = formatEmailBody(item.body);
    try {
      const sent = await sendEmail(token, {
        from: gmailAddress, fromName: item.sender_name + (item.sender_business ? " — " + item.sender_business : ""), to: item.to_email,
        subject: item.subject, body: body + complianceFooter(sender, line),
        html: htmlEmail(body, { ...sender, email: gmailAddress }, line), threadId: item.root_thread,
        headers: { [appIdHeader]: decision.label, ...(replyTo ? { "In-Reply-To": replyTo, References: replyTo } : {}) },
      });
      const { error: finishError } = await db.rpc("scheduler_finish_followup", { scheduler_key: key, target: item.followup_id, result: "delivered",
        gmail_message: sent.id, gmail_thread: sent.threadId, failure: null });
      if (finishError) continue;  // recorded later from Sent by its label; never resent
      outcome.sent++;
    } catch (failure) {
      const reason = (failure instanceof Error ? failure.message : "Delivery failed").slice(0, 300);
      if (isRateLimit(failure) || isDailyLimit(failure)) {
        await db.rpc("scheduler_finish_followup", { scheduler_key: key, target: item.followup_id, result: "retry", gmail_message: null, gmail_thread: null,
          failure: "Gmail asked to slow down: " + reason });
        outcome.postponed++;
      } else if (failure instanceof GmailError && (failure.status === 401 || failure.status === 403)) {
        // The login or a permission problem: nothing was sent. Back to approved, tried again later.
        await db.rpc("scheduler_finish_followup", { scheduler_key: key, target: item.followup_id, result: "retry", gmail_message: null, gmail_thread: null,
          failure: "Gmail login problem: " + reason });
        outcome.postponed++;
        await sendTelegram("⚠️ A follow-up could not be sent because of a Gmail login problem. Reconnect Gmail in Settings.");
      } else if (failure instanceof GmailError && failure.status >= 400 && failure.status < 500) {
        // Gmail clearly refused it (nothing was sent): recorded, not retried.
        await db.rpc("scheduler_finish_followup", { scheduler_key: key, target: item.followup_id, result: "failed", gmail_message: null, gmail_thread: null, failure: reason });
        outcome.failed++;
        await sendTelegram(`⚠️ Gmail refused a follow-up to ${item.business_name}: ${reason}`);
      }
      // Anything else (connection cut, timeout): the result is unknown, so it stays "sending" and is looked up in Sent
      // on the next run by its label. It is never sent again automatically.
    }
  }
  if (outcome.sent) await sendTelegram(`📨 ${outcome.sent} follow-up${outcome.sent === 1 ? "" : "s"} sent.`);
  return outcome;
}

// Automatic sending of approved first emails ("Send automatically" in Settings): each run (every 15 minutes) sends up to
// `perRun` of them, oldest approval first, never past your daily limit (the database counts it, keeping the slots of
// follow-ups due today). 6 per run reaches 500 a day; the 10-second gap keeps Gmail from asking to slow down. First
// emails whose result was not recorded are looked up in Gmail Sent first and never sent twice.
export const autoSendPerRun = 6;
export async function sendFirstEmailsAutomatically(db: ReturnType<typeof jobClient>, key: string,
  options: { perRun?: number; gapMs?: number; send?: Parameters<typeof sendFirstEmail>[5] } = {}) {
  const outcome = { sent: 0, refused: 0, failed: 0, settled: 0, stoppedBy: "" };
  const { data: senderRows, error } = await db.rpc("scheduler_sender", { scheduler_key: key });
  if (error) { console.error(JSON.stringify({ event: "auto_send_failed", message: error.message })); return outcome; }
  const sender = (senderRows as { gmail_address: string | null; gmail_token: string | null; sender_name: string | null; business_name: string | null;
    postal_address: string | null; auto_send: boolean }[] | null)?.[0];
  if (!sender?.auto_send) return outcome;
  const { data: stuckRows } = await db.rpc("scheduler_stuck_first_emails", { scheduler_key: key });
  const stuck = (stuckRows ?? []) as Stuck[];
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

  const steps: SendSteps = {
    claim: (id) => db.rpc("scheduler_claim_message", { scheduler_key: key, message_id: id }),
    finish: (id, delivered, gmailMessage, gmailThread, failure) => db.rpc("scheduler_finish_message", { scheduler_key: key, message_id: id, delivered,
      gmail_message: gmailMessage, gmail_thread: gmailThread, failure }),
    release: (id, failure) => db.rpc("scheduler_release_message", { scheduler_key: key, message_id: id, failure }),
    cancel: (id, failure) => db.rpc("scheduler_cancel_message", { scheduler_key: key, message_id: id, failure }),
  };
  const details = { gmail_address: sender.gmail_address, sender_name: sender.sender_name, business_name: sender.business_name, postal_address: sender.postal_address };
  const gap = options.gapMs ?? 10_000;
  for (const [index, item] of due.entries()) {
    if (index && gap) await new Promise((resolve) => setTimeout(resolve, gap));
    const result = await sendFirstEmail(steps, token, details, item.message_id, item.website_verdict ?? "", options.send);
    if (result.result === "sent") { outcome.sent++; continue; }
    if (result.result === "refused") { outcome.refused++; continue; }
    if (result.result === "failed") { outcome.failed++; continue; }
    // A limit, Gmail asking to slow down, a login problem, or an unknown result: stop this run; the next one carries on.
    outcome.stoppedBy = result.reason;
    if (result.result === "login") await sendTelegram("⚠️ Automatic sending paused: Gmail login problem. Reconnect Gmail in Settings.");
    break;
  }
  if (outcome.sent) await sendTelegram(`📤 ${outcome.sent} approved email${outcome.sent === 1 ? "" : "s"} sent automatically.`);
  console.log(JSON.stringify({ event: "auto_send", ...outcome }));
  return outcome;
}
