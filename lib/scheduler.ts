import { createHash, createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { decrypt } from "./crypto";
import { accessToken, findByMessageId, messageHeaders, sendEmail, threadState } from "./gmail";
import { supabaseKey, supabaseUrl } from "./env";
import { sendTelegram } from "./telegram";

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
  console.log(JSON.stringify({ event: "scheduler_ran", cron, ms: Date.now() - started }));
}

// The Gmail test, run from the scheduled job: refresh the Gmail login, read one conversation (read-only), send one
// email to your own address, and confirm Gmail kept the Message-ID the app chose (needed later to check, without
// resending, whether an email whose result was not recorded actually went out).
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
    const messageId = `<lh-test-${randomUUID()}@leadhunter.app>`;
    const sent = await timed("send_to_yourself", () => sendEmail(token, {
      from: test.gmail_address!, fromName: "LeadHunter test", to: test.gmail_address!,
      subject: "LeadHunter scheduler test (please ignore)",
      body: "This is an automatic test from LeadHunter's scheduled job. It was sent only to you. You can delete it.",
      headers: { "Message-ID": messageId, "X-LeadHunter-Test": test.test_id },
    }));
    const kept = await timed("read_back_headers", () => messageHeaders(token, sent.id, ["Message-ID", "X-LeadHunter-Test"]));
    const found = await timed("search_by_message_id", () => findByMessageId(token, messageId));
    steps.message_id_kept = kept["Message-ID"] === messageId;
    steps.custom_header_kept = kept["X-LeadHunter-Test"] === test.test_id;
    steps.found_by_message_id = found.includes(sent.id);
    passed = steps.message_id_kept === true && steps.found_by_message_id === true;
  } catch {
    passed = false;
  }
  await db.rpc("scheduler_gmail_test_finish", { scheduler_key: key, test_id: test.test_id, passed, result: steps });
  await sendTelegram(passed ? "✅ LeadHunter scheduler test passed: Gmail works from the scheduled job (test email sent to yourself)."
    : "⚠️ LeadHunter scheduler test failed. Open Settings → Background work to see which step failed.");
}
