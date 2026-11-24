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
function fakeServices(options: { waiting: boolean; sendFails?: boolean; keepMessageId?: boolean }) {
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
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "access", expires_in: 3600 });
    if (url.includes("/threads/thread-1")) return json({ messages: [{ payload: { headers: [{ name: "From", value: "me@example.org" }] } }] });
    if (url.endsWith("/messages/send")) {
      if (options.sendFails) return json({ error: { message: "Insufficient Permission", status: "PERMISSION_DENIED" } }, 403);
      sentRaw = Buffer.from((body as { raw: string }).raw, "base64url").toString("utf8");
      return json({ id: "m-1", threadId: "x-1" });
    }
    if (url.includes("/messages/m-1?format=metadata")) {
      const messageId = /^Message-ID: (.+)$/m.exec(sentRaw)?.[1] ?? "";
      const test = /^X-LeadHunter-Test: (.+)$/m.exec(sentRaw)?.[1] ?? "";
      return json({ payload: { headers: [{ name: "Message-ID", value: options.keepMessageId === false ? "<other@mail.gmail.com>" : messageId.trim() },
        { name: "X-LeadHunter-Test", value: test.trim() }] } });
    }
    if (url.includes("/messages?") && url.includes("rfc822msgid")) return json({ messages: options.keepMessageId === false ? [] : [{ id: "m-1" }] });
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

test("a run without a waiting test only records a heartbeat", async () => {
  const services = fakeServices({ waiting: false });
  await withFetch(services.fake, () => runScheduledJob("*/15 * * * *", { id: "abcdef123456", timestamp: "2026-11-24T10:00:00Z" }));
  assert.deepEqual(services.calls.map((call) => new URL(call.url).pathname), ["/rest/v1/rpc/scheduler_heartbeat"]);
  const beat = services.calls[0].body as { scheduler_key: string; version: string; source: string };
  assert.equal(beat.scheduler_key, schedulerKey());
  assert.equal(beat.source, "cloudflare");
  assert.match(beat.version, /^abcdef12 deployed 2026-11-24/);
});

test("the Gmail test sends one email to yourself only, with the app's Message-ID, and reports each step", async () => {
  const services = fakeServices({ waiting: true });
  await withFetch(services.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const sent = services.sent();
  assert.match(sent, /^To: <me@example\.org>$/m, "sent only to your own address");
  assert.match(sent, /^Message-ID: <lh-test-[0-9a-f-]+@leadhunter\.app>$/m);
  assert.equal(services.calls.filter((call) => call.url.endsWith("/messages/send")).length, 1, "exactly one email");
  const finish = services.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, unknown> };
  assert.equal(finish.passed, true);
  assert.equal(finish.result.message_id_kept, true);
  assert.equal(finish.result.found_by_message_id, true);
  assert.equal(finish.result.read_state, "no_reply");
});

test("a failed send or a Message-ID Gmail replaced is reported as a failed test, never retried", async () => {
  const failing = fakeServices({ waiting: true, sendFails: true });
  await withFetch(failing.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const failed = failing.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, { ok?: boolean; error?: string }> };
  assert.equal(failed.passed, false);
  assert.equal(failed.result.send_to_yourself.ok, false);
  assert.match(failed.result.send_to_yourself.error ?? "", /Insufficient Permission/);
  assert.equal(failing.calls.filter((call) => call.url.endsWith("/messages/send")).length, 1, "no retry");

  const replaced = fakeServices({ waiting: true, keepMessageId: false });
  await withFetch(replaced.fake, () => runScheduledJob("*/15 * * * *", undefined));
  const result = replaced.calls.find((call) => call.url.endsWith("/rpc/scheduler_gmail_test_finish"))!.body as { passed: boolean; result: Record<string, unknown> };
  assert.equal(result.passed, false);
  assert.equal(result.result.message_id_kept, false);
});

test("emails without extra headers are built exactly as before", () => {
  const email = { from: "me@example.org", fromName: "Me", to: "you@example.org", subject: "Hi", body: "Hello" };
  assert.equal(buildMime(email), buildMime({ ...email, headers: {} }));
  const raw = Buffer.from(buildMime({ ...email, headers: { "X-Test": "a\r\nBcc: evil@example.org", "Bad Name": "x" } }), "base64url").toString();
  assert.match(raw, /^X-Test: a Bcc: evil@example\.org$/m, "line breaks in a header value cannot add headers");
  assert.doesNotMatch(raw, /Bad Name/);
});
