import { createHash, createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { decrypt } from "./crypto";
import { accessToken, appIdHeader, findSentWithId, messageHeaders, sendEmail, threadState } from "./gmail";
import { supabaseKey, supabaseUrl } from "./env";
import { sendTelegram } from "./telegram";
import { followUpDraft } from "./followups";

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
