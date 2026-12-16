import assert from "node:assert/strict";
import { test } from "node:test";
import { encrypt } from "../lib/crypto";
import { buildMime } from "../lib/gmail";
import { runScheduledJob, schedulerKey, schedulerKeyHash } from "../lib/scheduler";

process.env.LEADHUNTER_SECRET = "s".repeat(48);
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
delete process.env.TELEGRAM_BOT_TOKEN;

// A stand-in for Supabase and Gmail: records every call; nothing leaves this process.
function fakeServices(options: { waiting: boolean; sendFails?: boolean; dropLabel?: boolean; followups?: unknown[] }) {
  const calls: { url: string; body: unknown }[] = [];
  let sentRaw = "";
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body && typeof init.body === "string" ? (() => { try { return JSON.parse(init.body as string); } catch { return init.body; } })() : null;
    calls.push({ url, body });
    if (url.endsWith("/rpc/scheduler_heartbeat")) return json({ gmail_test_waiting: options.waiting });
    if (url.endsWith("/rpc/scheduler_gmail_test_start")) {
      return json([{ test_id: "t-1", gmail_address: "me@example.org", gmail_token: encrypt("refresh-token"), sample_thread: "thread-1" }]);
    }
    if (url.endsWith("/rpc/scheduler_gmail_test_finish")) return json(null);
    if (url.endsWith("/rpc/scheduler_followups_to_prepare")) return json(options.followups ?? []);
    if (url.endsWith("/rpc/scheduler_followups_due") || url.endsWith("/rpc/scheduler_unresolved_followups")) return json([]);
    if (url.endsWith("/rpc/scheduler_save_followup_draft")) return json(true);
    if (url.endsWith("/rpc/scheduler_followups_summary")) return json(null);
    // Autopilot off: the database has nothing for it.
    if (/\/rpc\/scheduler_(places_to_save|draft_candidates|autopilot_summary)$/.test(url)) return json(null);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "access", expires_in: 3600 });
    if (url.includes("/threads/thread-1")) return json({ messages: [{ payload: { headers: [{ name: "From", value: "me@example.org" }] } }] });
    if (url.endsWith("/messages/send")) {
      if (options.sendFails) return json({ error: { message: "Insufficient Permission", status: "PERMISSION_DENIED" } }, 403);
      sentRaw = Buffer.from((body as { raw: string }).raw, "base64url").toString("utf8");
      return json({ id: "m-1", threadId: "x-1" });
    }
    // Like the real Gmail (seen in the first live test): the Message-ID is replaced, the app's own label is kept.
    if (url.includes("/messages/m-1?format=metadata")) {
      const label = /^X-LeadHunter-Id: (.+)$/m.exec(sentRaw)?.[1]?.trim() ?? "";
      return json({ payload: { headers: [{ name: "Message-ID", value: "<CAGmail123@mail.gmail.com>" },
        ...(options.dropLabel ? [] : [{ name: "X-LeadHunter-Id", value: label }])] } });
    }
    if (url.includes("/messages/other-1?format=metadata")) return json({ payload: { headers: [{ name: "X-LeadHunter-Id", value: "someone-else" }] } });
    if (url.includes("/messages?") && url.includes("in%3Asent")) return json({ messages: [{ id: "other-1" }, { id: "m-1" }] });
    return json({ error: "unexpected " + url }, 404);
  }) as typeof fetch;
  return { fake, calls, sent: () => sentRaw };
}

async function withFetch<T>(fake: typeof fetch, work: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await work(); } finally { globalThis.fetch = original; }
}

test("the scheduler key comes from LEADHUNTER_SECRET and only its hash is shared", () => {
  assert.match(schedulerKey(), /^[0-9a-f]{64}$/);
  assert.equal(schedulerKey(), schedulerKey(), "the same key every run");
  assert.match(schedulerKeyHash(), /^[0-9a-f]{64}$/);
  assert.notEqual(schedulerKeyHash(), schedulerKey());
});

test("a run without a waiting test records a heartbeat and only prepares follow-up drafts", async () => {
  const services = fakeServices({ waiting: false });
  await withFetch(services.fake, () => runScheduledJob("*/15 * * * *", { id: "abcdef123456", timestamp: "2026-11-24T10:00:00Z" }));
  assert.deepEqual(services.calls.map((call) => new URL(call.url).pathname), ["/rest/v1/rpc/scheduler_heartbeat",
    "/rest/v1/rpc/scheduler_followups_due", "/rest/v1/rpc/scheduler_unresolved_followups", "/rest/v1/rpc/scheduler_sender",
    "/rest/v1/rpc/scheduler_followups_to_prepare", "/rest/v1/rpc/scheduler_followups_summary", "/rest/v1/rpc/scheduler_drafts_to_approve",
    "/rest/v1/rpc/scheduler_sender", "/rest/v1/rpc/scheduler_autopilot_summary", "/rest/v1/rpc/scheduler_places_to_save",
    "/rest/v1/rpc/scheduler_draft_candidates"],
    "nothing due, automatic sending off: no Gmail, no sending");
  const beat = services.calls[0].body as { scheduler_key: string; version: string; source: string };
  assert.equal(beat.scheduler_key, schedulerKey());
  assert.equal(beat.source, "cloudflare");
  assert.match(beat.version, /^abcdef12 deployed 2026-11-24/);
});

test("runs every 3 minutes take turns: preparing and approving, follow-ups, first emails, checking, finding and drafting", async () => {
  const at = (minute: number) => Date.UTC(2026, 11, 5, 10, minute);
  const paths = async (minute: number) => {
    const services = fakeServices({ waiting: false });
    await withFetch(services.fake, () => runScheduledJob("*/3 * * * *", undefined, "cloudflare", at(minute)));
    return services.calls.map((call) => new URL(call.url).pathname.replace("/rest/v1/rpc/", "")).slice(1);
  };
  assert.deepEqual(await paths(0), ["scheduler_followups_to_prepare", "scheduler_followups_summary", "scheduler_drafts_to_approve"]);
  assert.deepEqual(await paths(3), ["scheduler_followups_due", "scheduler_unresolved_followups"]);
  assert.deepEqual(await paths(6), ["scheduler_sender"]);
  assert.deepEqual(await paths(9), ["scheduler_sender", "scheduler_autopilot_summary"]);
  assert.deepEqual(await paths(12), ["scheduler_places_to_save", "scheduler_draft_candidates"]);
  assert.deepEqual(await paths(15), ["scheduler_followups_to_prepare", "scheduler_followups_summary", "scheduler_drafts_to_approve"]);
  assert.deepEqual(await paths(57), ["scheduler_places_to_save", "scheduler_draft_candidates"]);
});

test("the Gmail test sends one email to yourself only and finds it again in Sent by the app's label", async () => {
  const services = fakeServices({ waiting: true });
  await withFetch(services.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const sent = services.sent();
  assert.match(sent, /^To: <me@example\.org>$/m, "sent only to your own address");
  assert.match(sent, /^X-LeadHunter-Id: test-[0-9a-f-]+$/m);
  assert.equal(services.calls.filter((call) => call.url.endsWith("/messages/send")).length, 1, "exactly one email");
  const search = services.calls.find((call) => call.url.includes("in%3Asent"))!.url;
  assert.match(decodeURIComponent(search), /in:sent to:me@example\.org after:\d+/);
  const finish = services.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, unknown> };
  assert.equal(finish.passed, true);
  assert.equal(finish.result.label_kept, true);
  assert.equal(finish.result.found_in_sent_by_label, true, "the unrelated sent email is not mistaken for it");
  assert.equal(finish.result.read_state, "no_reply");
});

test("a failed send or a missing label is reported as a failed test, never retried", async () => {
  const failing = fakeServices({ waiting: true, sendFails: true });
  await withFetch(failing.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const failed = failing.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, { ok?: boolean; error?: string }> };
  assert.equal(failed.passed, false);
  assert.equal(failed.result.send_to_yourself.ok, false);
  assert.match(failed.result.send_to_yourself.error ?? "", /Insufficient Permission/);
  assert.equal(failing.calls.filter((call) => call.url.endsWith("/messages/send")).length, 1, "no retry");

  const unlabelled = fakeServices({ waiting: true, dropLabel: true });
  await withFetch(unlabelled.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const result = unlabelled.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, unknown> };
  assert.equal(result.passed, false);
  assert.equal(result.result.label_kept, false);
  assert.equal(result.result.found_in_sent_by_label, false);
});

test("emails without extra headers are built exactly as before", () => {
  const email = { from: "me@example.org", fromName: "Me", to: "you@example.org", subject: "Hi", body: "Hello" };
  assert.equal(buildMime(email), buildMime({ ...email, headers: {} }));
  const raw = Buffer.from(buildMime({ ...email, headers: { "X-Test": "a\r\nBcc: evil@example.org", "Bad Name": "x" } }), "base64url").toString();
  assert.match(raw, /^X-Test: a Bcc: evil@example\.org$/m, "line breaks in a header value cannot add headers");
  assert.doesNotMatch(raw, /Bad Name/);
});

test("due follow-ups are prepared as drafts with your approved wording, never sent", async () => {
  const services = fakeServices({ waiting: false, followups: [
    { followup_id: "f-1", step: 1, business_name: "Chauncy's Automotive", root_subject: "Website for Chauncy's Automotive", sender_name: "Chris", sender_business: "Realtech Labs" },
    { followup_id: "f-2", step: 2, business_name: "Ace Barber", root_subject: "Re: An idea for Ace Barber", sender_name: "Chris", sender_business: null },
  ] });
  await withFetch(services.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const saved = services.calls.filter((call) => call.url.endsWith("/rpc/scheduler_save_followup_draft")).map((call) => call.body as { target: string; draft_subject: string; draft_body: string });
  assert.deepEqual(saved.map((item) => item.target), ["f-1", "f-2"]);
  assert.equal(saved[0].draft_subject, "Re: Website for Chauncy's Automotive");
  assert.equal(saved[1].draft_subject, "Re: An idea for Ace Barber", "never 'Re: Re:'");
  assert.match(saved[0].draft_body, /Chauncy's Automotive/);
  assert.match(saved[0].draft_body, /Best regards,\nChris\nRealtech Labs$/);
  assert.match(saved[1].draft_body, /(last|final)/i, "Follow-up 2 is the last note");
  assert.equal(services.calls.filter((call) => call.url.includes("gmail")).length, 0, "nothing is sent");
});
