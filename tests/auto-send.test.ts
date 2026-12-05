import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { encrypt } from "../lib/crypto";
import { approveDraftsAutomatically, schedulerKey, sendFirstEmailsAutomatically } from "../lib/scheduler";
import { classifyFailure, refusedForGood, sendFirstEmail, settleStuck, type SendSteps } from "../lib/sending";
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
async function job(options: { autoSend: boolean; due: number; send?: "ok" | "slow"; scheduled?: boolean }) {
  const calls: string[] = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const original = globalThis.fetch;
  let sent = 0;
  const finished: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = url.replace(/^https:\/\/[^/]+/, "").split("?")[0];
    calls.push(path.replace(/^.*\/rpc\//, "rpc:"));
    if (path.endsWith("/rpc/scheduler_sender")) return json([{ ...sender, gmail_token: encrypt("refresh"), auto_send: options.autoSend }]);
    if (path.endsWith("/rpc/scheduler_stuck_first_emails")) return json([]);
    if (path.endsWith("/rpc/scheduler_first_emails")) {
      return json(Array.from({ length: options.due }, (_, index) => ({ message_id: "m-" + index, to_email: `x@s${index}.example`, website_verdict: "" })));
    }
    if (path.endsWith("/rpc/scheduler_claim_messages")) {
      const targets = (JSON.parse(String(init?.body ?? "{}")) as { targets: string[] }).targets;
      return json(targets.map((id) => ({ message_id: id, ...claimed[0] })));
    }
    if (path.endsWith("/rpc/scheduler_finish_messages")) finished.push(...(JSON.parse(String(init?.body ?? "{}")) as { results: Record<string, unknown>[] }).results);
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
    return { outcome, calls, sent, finished };
  } finally { globalThis.fetch = original; }
}

test("the scheduled job sends nothing while automatic sending is off", async () => {
  const result = await job({ autoSend: false, due: 3 });
  assert.equal(result.sent, 0);
  assert.deepEqual(result.calls, ["rpc:scheduler_sender"]);
});

test("the scheduled job sends what the database hands it, after checking for unsubscribes, in bulk", async () => {
  const result = await job({ autoSend: true, due: 30 });
  assert.equal(result.outcome.sent, 30);
  assert.equal(result.calls.filter((call) => call === "rpc:scheduler_claim_messages").length, 1, "one call claims them all");
  assert.equal(result.calls.filter((call) => call === "rpc:scheduler_finish_messages").length, 3, "results recorded 10 at a time");
  assert.equal(result.finished.filter((item) => item.outcome === "delivered").length, 30);
  assert.ok(result.calls.length <= 47, `fits Cloudflare's free-plan request limit (${result.calls.length} requests)`);
  assert.ok(result.calls.indexOf("/gmail/v1/users/me/messages") < result.calls.indexOf("rpc:scheduler_claim_messages"), "inbox checked first");
});

test("the scheduled job stops the run when Gmail asks to slow down (the rest go back in the queue)", async () => {
  const result = await job({ autoSend: true, due: 3, send: "slow" });
  assert.equal(result.outcome.sent, 0);
  assert.equal(result.calls.filter((call) => call === "/gmail/v1/users/me/messages/send").length, 1, "no more sends after Gmail said slow down");
  assert.deepEqual(result.finished.map((item) => item.outcome), ["retry", "retry", "retry"]);
  assert.match(result.outcome.stoppedBy, /HTTP 429/);
});

test("Gmail failures are classified the same way everywhere", () => {
  assert.equal(classifyFailure(new GmailError(429, "rateLimitExceeded", "")), "wait");
  assert.equal(classifyFailure(new GmailError(403, "dailyLimitExceeded", "")), "daily");
  assert.equal(classifyFailure(new GmailError(401, "", "")), "login");
  assert.equal(classifyFailure(new GmailError(400, "INVALID_ARGUMENT", "")), "failed");
  assert.equal(classifyFailure(new TypeError("fetch failed")), "unknown");
});

test("automatic approval: UK, Canada and Australia are confirmed for you; every other check still applies", async () => {
  const base = { sequence_step: 0, review_status: "qualified", website_verdict: "no_website_found", entity_type: "unknown", contact_status: "corroborated",
    contact_source: "website", contact_no_marketing: false, suppressed: false, confirmed_website: null, conflict: null,
    sender_name: "Chris", sender_business: "", postal_address: "Worldwide" };
  const drafts = [
    { ...base, message_id: "uk", country: "GB" },
    { ...base, message_id: "ca", country: "CA" },
    { ...base, message_id: "au", country: "AU", sequence_step: 1 },
    { ...base, message_id: "us", country: "US" },
    { ...base, message_id: "sole", country: "GB", entity_type: "sole_trader" },
    { ...base, message_id: "notice", country: "US", contact_no_marketing: true },
    { ...base, message_id: "dupe", country: "US", conflict: "x@y.example was already emailed (sent)" },
    { ...base, message_id: "unqualified", country: "US", review_status: "new" },
  ];
  let decisions: { id: string; eligibility: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/rpc/scheduler_drafts_to_approve")) return json(drafts);
    if (url.endsWith("/rpc/scheduler_approve_drafts")) {
      decisions = (JSON.parse(String(init?.body)) as { decisions: typeof decisions }).decisions;
      return json(decisions.length);
    }
    return json(null);
  }) as typeof fetch;
  try {
    const db = createClient("https://db.example.test", "sb_publishable_test", { auth: { persistSession: false } });
    const outcome = await approveDraftsAutomatically(db, schedulerKey());
    assert.deepEqual(decisions.map((item) => item.id), ["uk", "ca", "au", "us"]);
    assert.deepEqual(outcome, { approved: 4, kept: 4 });
    assert.equal(decisions[0].eligibility.confirmed_in_bulk, "limited company");
    assert.equal(decisions[1].eligibility.confirmed_in_bulk, "address published");
    assert.equal(decisions[0].eligibility.auto_approved, true);
  } finally { globalThis.fetch = original; }
});

test("UK: an unconfirmed business asks for the limited-company confirmation; one marked as a sole trader says so", async () => {
  const { checkEligibility } = await import("../lib/eligibility");
  const base = { country: "GB", reviewStatus: "qualified", websiteVerdict: "no_website_found", suppressed: false, confirmedPublication: false,
    contact: { status: "corroborated", source: "website", noMarketingNotice: false }, sender: { senderName: "Chris", businessName: "", postalAddress: "Worldwide" } };
  assert.match(checkEligibility({ ...base, entityType: "unknown" }).blockers.join(), /confirm the business is a corporate subscriber/);
  assert.match(checkEligibility({ ...base, entityType: "sole_trader" }).blockers.join(), /marked as a sole trader/);
  assert.equal(checkEligibility({ ...base, entityType: "corporate" }).eligible, true);
});
