import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { encrypt } from "../lib/crypto";
import { schedulerKey, sendFirstEmailsAutomatically } from "../lib/scheduler";
import { refusedForGood, sendFirstEmail, settleStuck, type SendSteps } from "../lib/sending";
import { GmailError } from "../lib/gmail";

process.env.LEADHUNTER_SECRET = "s".repeat(48);
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
delete process.env.TELEGRAM_BOT_TOKEN;

const sender = { gmail_address: "me@example.org", sender_name: "Chris", business_name: "Realtech Labs", postal_address: "Worldwide" };

function steps(claim: { data?: unknown; error?: string }) {
  const log: string[] = [];
  const result: SendSteps = {
    claim: async () => ({ data: claim.data ?? null, error: claim.error ? { message: claim.error } : null }),
    finish: async (_id, delivered, gmailMessage) => { log.push(`finish:${delivered}:${gmailMessage}`); return { error: null }; },
    release: async (_id, failure) => { log.push("release:" + failure.slice(0, 20)); },
    cancel: async () => { log.push("cancel"); },
  };
  return { steps: result, log };
}
const claimed = [{ to_email: "owner@shop.example", subject: "A website for Shop", body: "Hi there,\n\nA short note.\n\nBest regards,\nChris", label: "fe-123" }];

test("a first email is sent with the app's label and recorded", async () => {
  const { steps: s, log } = steps({ data: claimed });
  let raw = "";
  const outcome = await sendFirstEmail(s, "token", sender, "m-1", "no_website_found", async (_token, email) => {
    raw = email.headers?.["X-LeadHunter-Id"] ?? "";
    return { id: "g-1", threadId: "t-1" };
  });
  assert.deepEqual(outcome, { result: "sent" });
  assert.equal(raw, "fe-123");
  assert.deepEqual(log, ["finish:true:g-1"]);
});

test("refusals for good leave the queue; the daily limit and other database errors do not", async () => {
  for (const reason of ["Not sent: x@y.example was already emailed (sent)", "Recipient is suppressed", "Business is excluded from outreach"]) {
    const { steps: s, log } = steps({ error: reason });
    assert.equal((await sendFirstEmail(s, "t", sender, "m", "")).result, "refused");
    assert.deepEqual(log, ["cancel"]);
    assert.ok(refusedForGood(reason));
  }
  const daily = steps({ error: "Daily sending limit reached (50 of 50)" });
  assert.equal((await sendFirstEmail(daily.steps, "t", sender, "m", "")).result, "daily");
  assert.deepEqual(daily.log, []);
  const other = steps({ error: "canceling statement due to statement timeout" });
  assert.equal((await sendFirstEmail(other.steps, "t", sender, "m", "")).result, "blocked");
  assert.deepEqual(other.log, [], "stays queued");
});

test("Gmail failures: slow down and login go back to the queue, a refusal is recorded, a cut connection is never resent", async () => {
  const cases: [unknown, string, string[]][] = [
    [new GmailError(429, "rateLimitExceeded", ""), "wait", ["release:Gmail API returned H"]],
    [new GmailError(401, "", "invalid credentials"), "login", ["release:Gmail API returned H"]],
    [new GmailError(400, "INVALID_ARGUMENT", "Invalid To header"), "failed", ["finish:false:null"]],
    [new TypeError("fetch failed"), "unknown", []],
  ];
  for (const [failure, expected, log] of cases) {
    const fake = steps({ data: claimed });
    const outcome = await sendFirstEmail(fake.steps, "t", sender, "m", "", async () => { throw failure; });
    assert.equal(outcome.result, expected);
    assert.deepEqual(fake.log, log);
  }
});

test("stuck first emails are looked up by label, or by address when they have none", async () => {
  const lookups: (string | null)[] = [];
  const settled: [string, string | null][] = [];
  const count = await settleStuck([
    { message_id: "a", to_email: "a@x.example", label: "fe-a", claimed_at: new Date().toISOString(), approved_at: null },
    { message_id: "b", to_email: "b@x.example", label: null, claimed_at: null, approved_at: "2026-11-30T10:00:00Z" },
  ], "token", async (id, gmailMessage) => { settled.push([id, gmailMessage]); }, async (_token, to, _since, appId) => {
    lookups.push(appId);
    return to.startsWith("a@") ? [{ id: "g-a", threadId: "t-a" }] : [];
  });
  assert.equal(count, 2);
  assert.deepEqual(lookups, ["fe-a", null]);
  assert.deepEqual(settled, [["a", "g-a"], ["b", null]]);
});

// The scheduled job, against a stand-in for Supabase and Gmail (nothing leaves this process).
async function job(options: { autoSend: boolean; due: number; send?: "ok" | "slow" }) {
  const calls: string[] = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const original = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = url.replace(/^https:\/\/[^/]+/, "").split("?")[0];
    calls.push(path.replace(/^.*\/rpc\//, "rpc:"));
    if (path.endsWith("/rpc/scheduler_sender")) return json([{ ...sender, gmail_token: encrypt("refresh"), auto_send: options.autoSend }]);
    if (path.endsWith("/rpc/scheduler_stuck_first_emails")) return json([]);
    if (path.endsWith("/rpc/scheduler_first_emails")) {
      return json(Array.from({ length: options.due }, (_, index) => ({ message_id: "m-" + index, to_email: `x@s${index}.example`, website_verdict: "" })));
    }
    if (path.endsWith("/rpc/scheduler_claim_message")) return json(claimed);
    if (path.includes("/rpc/")) return json(null);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "access", expires_in: 3600 });
    if (path.endsWith("/users/me/messages")) return json({ messages: [] });
    if (path.endsWith("/messages/send")) {
      if (options.send === "slow") return json({ error: { message: "Too many", errors: [{ reason: "rateLimitExceeded" }] } }, 429);
      sent++;
      return json({ id: "g-" + sent, threadId: "t-" + sent });
    }
    return json({ error: "unexpected " + url }, 404);
  }) as typeof fetch;
  try {
    const db = createClient("https://db.example.test", "sb_publishable_test", { auth: { persistSession: false } });
    const outcome = await sendFirstEmailsAutomatically(db, schedulerKey(), { gapMs: 0 });
    return { outcome, calls, sent };
  } finally { globalThis.fetch = original; }
}

test("the scheduled job sends nothing while automatic sending is off", async () => {
  const result = await job({ autoSend: false, due: 3 });
  assert.equal(result.sent, 0);
  assert.deepEqual(result.calls, ["rpc:scheduler_sender"]);
});

test("the scheduled job sends what the database hands it, after checking for unsubscribes", async () => {
  const result = await job({ autoSend: true, due: 3 });
  assert.equal(result.outcome.sent, 3);
  assert.equal(result.calls.filter((call) => call === "rpc:scheduler_finish_message").length, 3);
  assert.ok(result.calls.indexOf("/gmail/v1/users/me/messages") < result.calls.indexOf("rpc:scheduler_claim_message"), "inbox checked first");
});

test("the scheduled job stops the run when Gmail asks to slow down (the email stays queued)", async () => {
  const result = await job({ autoSend: true, due: 3, send: "slow" });
  assert.equal(result.outcome.sent, 0);
  assert.equal(result.calls.filter((call) => call === "rpc:scheduler_claim_message").length, 1);
  assert.equal(result.calls.filter((call) => call === "rpc:scheduler_release_message").length, 1);
  assert.match(result.outcome.stoppedBy, /HTTP 429/);
});
