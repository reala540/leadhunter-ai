import assert from "node:assert/strict";
import { test } from "node:test";
import { encrypt } from "../lib/crypto";
import { schedulerKey, sendDueFollowUps } from "../lib/scheduler";
import { createClient } from "@supabase/supabase-js";

process.env.LEADHUNTER_SECRET = "s".repeat(48);
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
delete process.env.TELEGRAM_BOT_TOKEN;

const due = (mode: "dry_run" | "live") => ({ followup_id: "f-1", message_id: "m-fu", step: 1, to_email: "owner@shop.example",
  subject: "Re: Website for Shop", body: "Hi there,\n\nFollowing up.\n\nBest regards,\nChris", unsubscribe_token: "u-1", root_message_id: "m-root",
  root_thread: "thread-root", root_gmail_message: "g-root", website_verdict: "no_website_found", business_name: "Shop", mode,
  gmail_address: "me@example.org", gmail_token: null, sender_name: "Chris", sender_business: "Realtech Labs", postal_address: "Worldwide" });

type Options = { mode?: "dry_run" | "live"; due?: boolean; threadFails?: boolean; replied?: boolean; claim?: string; send?: "ok" | "refused" | "network";
  unresolved?: { found: boolean; minutesAgo: number }; inboxFails?: boolean };

// A stand-in for Supabase and Gmail: records every call; nothing leaves this process.
function services(options: Options) {
  const calls: { path: string; body: Record<string, unknown> | null }[] = [];
  let sentRequest: { raw: string; threadId?: string } | null = null;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === "string" ? (() => { try { return JSON.parse(init.body as string); } catch { return null; } })() : null;
    const path = url.replace(/^https:\/\/[^/]+/, "").split("?")[0];
    calls.push({ path, body });
    if (path.endsWith("/rpc/scheduler_followups_due")) return json(options.due === false ? [] : [due(options.mode ?? "live")]);
    if (path.endsWith("/rpc/scheduler_unresolved_followups")) return json(options.unresolved
      ? [{ followup_id: "f-9", to_email: "lost@shop.example", label: "fu-lost", claimed_at: new Date(Date.now() - options.unresolved.minutesAgo * 60_000).toISOString() }] : []);
    if (path.endsWith("/rpc/scheduler_gmail_login")) return json([{ gmail_address: "me@example.org", gmail_token: encrypt("refresh-token") }]);
    if (path.endsWith("/rpc/scheduler_claim_followups")) return json([{ followup_id: "f-1", outcome: options.claim ?? (options.mode === "dry_run" ? "dry_run" : "claimed"), label: "fu-abc", detail: null }]);
    // Gmail's batch endpoint: each requested GET answered as its own part.
    if (path === "/batch/gmail/v1") {
      const gets = [...String(init?.body ?? "").matchAll(/GET \/gmail\/v1\/users\/me\/([^\r\n]+)/g)].map((match) => match[1].split("?")[0]);
      const answer = (get: string) => {
        if (get === "threads/thread-root") {
          if (options.threadFails) return null;
          return { id: "thread-root", messages: [{ payload: { headers: [{ name: "From", value: "me@example.org" }] } },
            ...(options.replied ? [{ payload: { headers: [{ name: "From", value: "Owner <owner@shop.example>" }, { name: "Subject", value: "Re: hi" }] }, snippet: "Sounds good" }] : [])] };
        }
        if (get === "messages/g-root") return { id: "g-root", payload: { headers: [{ name: "Message-ID", value: "<root123@mail.gmail.com>" }] } };
        return null;
      };
      if (options.threadFails && gets.some((get) => get.startsWith("threads/"))) return json({ error: { message: "backend error" } }, 500);
      const parts = gets.map((get, index) => { const value = answer(get); return `--batch_x\r\nContent-Type: application/http\r\nContent-ID: <response-m${index}>\r\n\r\n`
        + (value ? `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n` : "HTTP/1.1 404 Not Found\r\n\r\n"); });
      return new Response(parts.join("") + "--batch_x--", { status: 200, headers: { "Content-Type": "multipart/mixed; boundary=batch_x" } });
    }
    if (path.includes("/rpc/")) return json(null);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "access", expires_in: 3600 });
    if (path.endsWith("/threads/thread-root")) {
      if (options.threadFails) return json({ error: { message: "backend error" } }, 500);
      return json({ messages: [{ payload: { headers: [{ name: "From", value: "me@example.org" }] } },
        ...(options.replied ? [{ payload: { headers: [{ name: "From", value: "Owner <owner@shop.example>" }, { name: "Subject", value: "Re: hi" }] }, snippet: "Sounds good" }] : [])] });
    }
    if (path.endsWith("/users/me/messages") && url.includes("in%3Ainbox")) return options.inboxFails ? json({}, 500) : json({ messages: [] });
    if (path.endsWith("/users/me/messages") && url.includes("in%3Asent")) return json({ messages: options.unresolved?.found ? [{ id: "sent-9" }] : [] });
    if (path.endsWith("/messages/sent-9")) return json({ payload: { headers: [{ name: "X-LeadHunter-Id", value: "fu-lost" }] } });
    if (path.endsWith("/messages/g-root")) return json({ payload: { headers: [{ name: "Message-ID", value: "<root123@mail.gmail.com>" }] } });
    if (path.endsWith("/messages/send")) {
      if (options.send === "network") throw new TypeError("fetch failed: connection reset");
      if (options.send === "refused") return json({ error: { message: "Invalid To header", status: "INVALID_ARGUMENT" } }, 400);
      sentRequest = body as { raw: string; threadId?: string };
      return json({ id: "g-fu", threadId: "thread-root" });
    }
    return json({ error: "unexpected " + url }, 404);
  }) as typeof fetch;
  const rpc = (name: string) => calls.filter((call) => call.path.endsWith("/rpc/" + name));
  // Results recorded in bulk, one entry per follow-up.
  const finished = () => rpc("scheduler_finish_followups").flatMap((call) => (call.body?.results ?? []) as Record<string, unknown>[]);
  return { fake, calls, rpc, finished, sent: () => sentRequest, raw: () => sentRequest ? Buffer.from(sentRequest.raw, "base64url").toString("utf8") : "" };
}

async function run(options: Options) {
  const fake = services(options);
  const original = globalThis.fetch;
  globalThis.fetch = fake.fake;
  try {
    const db = createClient("https://db.example.test", "sb_publishable_test", { auth: { persistSession: false } });
    const outcome = await sendDueFollowUps(db, schedulerKey(), { gapMs: 0 });
    return { ...fake, outcome };
  } finally { globalThis.fetch = original; }
}

test("dry run: every check is done, nothing is sent", async () => {
  const result = await run({ mode: "dry_run" });
  assert.equal(result.outcome.dryRun, 1);
  assert.equal(result.rpc("scheduler_claim_followups")[0].body?.dry_run, true);
  assert.equal(result.calls.filter((call) => call.path.endsWith("/messages/send")).length, 0);
  assert.equal(result.calls.filter((call) => call.path === "/batch/gmail/v1").length, 1, "the reply check still runs");
});

test("live: one reply in the first email's conversation, with the app's label, then recorded", async () => {
  const result = await run({ mode: "live" });
  assert.equal(result.outcome.sent, 1);
  assert.equal(result.sent()?.threadId, "thread-root", "sent into the same Gmail conversation");
  const raw = result.raw();
  assert.match(raw, /^X-LeadHunter-Id: fu-abc$/m);
  assert.match(raw, /^In-Reply-To: <root123@mail\.gmail\.com>$/m);
  assert.match(raw, /^Subject: Re: Website for Shop$/m);
  const finish = result.finished()[0];
  assert.equal(finish.result, "delivered");
  assert.equal(finish.gmail_message, "g-fu");
});

test("a failed reply check postpones (never assumes no reply); a reply cancels", async () => {
  const failed = await run({ mode: "live", threadFails: true });
  assert.equal(failed.outcome.postponed, 1);
  assert.match(String(failed.rpc("scheduler_postpone_followups")[0].body?.why), /could not be checked for a reply/);
  assert.equal(failed.rpc("scheduler_claim_followups").length, 0);
  const inbox = await run({ mode: "live", inboxFails: true });
  assert.match(String(inbox.rpc("scheduler_postpone_followups")[0].body?.why), /unsubscribe requests/);
  const replied = await run({ mode: "live", replied: true });
  assert.equal(replied.rpc("scheduler_record_thread_state")[0].body?.state, "replied");
  assert.equal(replied.calls.filter((call) => call.path.endsWith("/messages/send")).length, 0);
});

test("Gmail refusing is recorded (not retried); a cut connection leaves it for the Sent check, never resent", async () => {
  const refused = await run({ mode: "live", send: "refused" });
  assert.equal(refused.finished()[0].result, "failed");
  const cut = await run({ mode: "live", send: "network" });
  assert.equal(cut.finished().length, 0, "result unknown: nothing recorded, nothing resent");
  assert.equal(cut.calls.filter((call) => call.path.endsWith("/messages/send")).length, 1);
});

test("an unknown result is found in Sent by its label, or waits for your decision", async () => {
  const found = await run({ due: false, unresolved: { found: true, minutesAgo: 5 } });
  assert.equal(found.rpc("scheduler_finish_followup")[0].body?.result, "delivered");
  assert.equal(found.calls.filter((call) => call.path.endsWith("/messages/send")).length, 0);
  const lost = await run({ due: false, unresolved: { found: false, minutesAgo: 30 } });
  assert.equal(lost.rpc("scheduler_followup_needs_decision").length, 1);
  const recent = await run({ due: false, unresolved: { found: false, minutesAgo: 5 } });
  assert.equal(recent.rpc("scheduler_followup_needs_decision").length, 0, "Gmail search gets time to catch up first");
});
