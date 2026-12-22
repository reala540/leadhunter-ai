import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { encrypt } from "../lib/crypto";
import { schedulerKey } from "../lib/scheduler";
import { checkConversations, draftAutomatically, findAndSave } from "../lib/autopilot";
import { evidenceFor } from "../lib/evidence";
import { inboxBounces, isAutoReply } from "../lib/gmail";
import type { Place } from "../lib/stored";

process.env.LEADHUNTER_SECRET = "s".repeat(48);
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
delete process.env.TELEGRAM_BOT_TOKEN;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
type Handler = (path: string, body: Record<string, unknown>, url: string) => Response | Promise<Response> | undefined;

// A stand-in for Supabase and Gmail (nothing leaves this process). Returns every call and the bodies of database calls.
async function run<T>(handler: Handler, work: (db: SupabaseClient) => Promise<T>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = url.replace(/^https:\/\/[^/]+/, "").split("?")[0].replace(/^.*\/rpc\//, "rpc:");
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(init?.body ?? "{}")); } catch { /* not JSON */ }
    calls.push({ path, body });
    const answer = await handler(path, body, url);
    if (answer) return answer;
    if (path.startsWith("rpc:")) return json(null);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "access", expires_in: 3600 });
    return json({ error: "unexpected " + url }, 404);
  }) as typeof fetch;
  try {
    const db = createClient("https://db.example.test", "sb_publishable_test", { auth: { persistSession: false } });
    return { result: await work(db), calls };
  } finally { globalThis.fetch = original; }
}

const place = (name: string, extra: Partial<Place> = {}): Place => ({
  id: "p-" + name, dataset_id: "d-1", source: "osm_extract", source_id: "n-" + name, source_url: "https://www.openstreetmap.org/node/1",
  identity: "i".repeat(60) + name.slice(0, 4).padEnd(4, "x"), name, category: "cafe", country: "US", subdivision_code: "US-DE", subdivision_name: "Delaware",
  county_name: null, city_id: "c-1", city_name: "Dover", address: "1 Main St", phone: "+1 302 555 0100", email: "hello@" + name.toLowerCase() + ".example",
  website: null, website_status: "unknown", observed_at: "2026-12-01T00:00:00Z", overture_name: null, overture_websites: null, overture_socials: null,
  overture_status: null, overture_checked_at: null, web_status: "no_site_found", web_url: null, web_reason: "no website found",
  web_checked_at: "2026-12-10T00:00:00Z", prospect_status: "likely_prospect", overture_phones: null, overture_emails: null, has_email: true,
  contact_rank: 0, web_improvements: null, research_status: null, research_url: null, research_note: null, research_at: null, research_requested_at: null,
  ...extra,
});
const dataset = { id: "d-1", source: "osm_extract", region: "us-de", region_name: "Delaware", status: "active", record_count: 2,
  source_timestamp: "2026-12-01T00:00:00Z", license: "ODbL", attribution: "© OpenStreetMap contributors", started_at: "2026-12-01T00:00:00Z",
  finished_at: null, error: null };

test("finding saves new businesses with their contacts and queues them for deep research, in three database calls", async () => {
  const places = [place("Brew"), place("Bean")];
  const { result, calls } = await run((path, body) => {
    if (path === "rpc:scheduler_places_to_save") return json({ places, datasets: [dataset] });
    if (path === "rpc:scheduler_save_places") {
      const records = ((body.groups as { records: { identity: string }[] }[])[0]).records;
      return json({ jobs: [{ imported: records.length }], leads: records.map((record, index) => ({ id: "b-" + index, identity: record.identity,
        website_verdict: "unchecked", review_status: "new" })) });
    }
    if (path === "rpc:scheduler_save_evidence") return json(2);
  }, (db) => findAndSave(db, schedulerKey()));
  assert.deepEqual(result, { saved: 2, researching: 2 });
  assert.deepEqual(calls.map((call) => call.path), ["rpc:scheduler_places_to_save", "rpc:scheduler_save_places", "rpc:scheduler_save_evidence"]);
  const evidence = calls[2].body as { contacts: { kind: string; value: string }[]; changes: { verdict: string }[]; identities: string[] };
  assert.deepEqual(evidence.contacts.filter((contact) => contact.kind === "email").map((contact) => contact.value).sort(),
    ["hello@bean.example", "hello@brew.example"]);
  assert.ok(evidence.contacts.some((contact) => contact.kind === "phone" && contact.value === "+13025550100"), "phone numbers in international form");
  assert.deepEqual(evidence.changes.map((change) => change.verdict), ["no_website_found", "no_website_found"], "the overnight check comes along");
  assert.equal(evidence.identities.length, 2);
});

test("finding does nothing when the database has nothing to add (Autopilot off, or enough waiting)", async () => {
  const { result, calls } = await run((path) => path === "rpc:scheduler_places_to_save" ? json({ places: [], datasets: [] }) : undefined,
    (db) => findAndSave(db, schedulerKey()));
  assert.deepEqual(result, { saved: 0, researching: 0 });
  assert.equal(calls.length, 1);
});

test("drafting writes each lead's email and saves them all in one call; it stops before the request limit", async () => {
  const leads = Array.from({ length: 4 }, (_, index) => ({ business_id: "b-" + index, name: "Shop " + index, city: "Dover", category: "cafe",
    verdict: "no_website_found", verified_website: null, website: null, verified_at: null, email: `x@s${index}.example`, improvements: null,
    sender_name: "Chris", sender_business: "Realtech Labs", offer: "websites" }));
  let left = 20;
  const written: string[] = [];
  const { result, calls } = await run((path, body) => {
    if (path === "rpc:scheduler_draft_candidates") return json(leads);
    if (path === "rpc:scheduler_save_drafts") return json((body.drafts as unknown[]).length);
  }, (db) => draftAutomatically(db, schedulerKey(), 8, () => left, async (facts) => {
    written.push(facts.name);
    left -= 5;
    return { subject: "A website for " + facts.name, body: "Hello", generatedBy: "ai" };
  }));
  assert.deepEqual(written, ["Shop 0", "Shop 1", "Shop 2"], "the fourth waits for the next run");
  assert.deepEqual(result, { drafted: 3 });
  const saved = calls.find((call) => call.path === "rpc:scheduler_save_drafts")!.body.drafts as { email: string; subject: string }[];
  assert.deepEqual(saved.map((draft) => draft.email), ["x@s0.example", "x@s1.example", "x@s2.example"]);
});

test("checking conversations records replies and bounces (in the thread or in the inbox) and reads Gmail in a few requests", async () => {
  const threads = Array.from({ length: 3 }, (_, index) => ({ message_id: "m-" + index, to_email: `x@s${index}.example`, thread_id: "t-" + index,
    business_name: "Shop " + index }));
  const thread = (id: string, replyFrom: string | null) => ({ id, messages: [
    { id: id + "a", payload: { headers: [{ name: "From", value: "me@example.org" }, { name: "Subject", value: "A website" }] } },
    ...(replyFrom ? [{ id: id + "b", snippet: "Thanks, tell me more", payload: { headers: [{ name: "From", value: replyFrom }, { name: "Subject", value: "Re: A website" }] } }] : []),
  ] });
  const batch = (parts: unknown[]) => new Response(parts.map((part, index) =>
    `--batch_x\r\nContent-Type: application/http\r\nContent-ID: <response-m${index}>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(part)}\r\n`).join("") + "--batch_x--",
  { headers: { "Content-Type": "multipart/mixed; boundary=batch_x" } });
  let recorded: Record<string, unknown> = {};
  let batches = 0;
  const { result, calls } = await run((path, body, url) => {
    if (path === "rpc:scheduler_sender") return json([{ gmail_address: "me@example.org", gmail_token: encrypt("refresh") }]);
    if (path === "rpc:scheduler_threads_to_check") return json(threads);
    if (path === "rpc:scheduler_record_threads") { recorded = body; return json({ replied: ["Shop 0"], unsubscribed: [], bounced: ["Shop 1", "x@old.example"] }); }
    if (path.endsWith("/batch/gmail/v1")) {
      batches++;
      return batch(batches === 1 ? [thread("t-0", "owner@s0.example"), thread("t-1", "Mail Delivery Subsystem <mailer-daemon@googlemail.com>"), thread("t-2", null)]
        : [{ id: "n1", snippet: "Address not found Your message wasn't delivered to x@old.example because the address couldn't be found",
          payload: { headers: [{ name: "From", value: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>" }] } }]);
    }
    if (path.endsWith("/users/me/messages")) return json(url.includes("mailer-daemon") ? { messages: [{ id: "n1" }] } : { messages: [] });
  }, (db) => checkConversations(db, schedulerKey()));
  assert.deepEqual(recorded.results, [{ id: "m-0", state: "replied" }, { id: "m-1", state: "bounced" }], "the quiet one records nothing");
  assert.deepEqual(recorded.bounced_addresses, ["x@old.example"]);
  assert.deepEqual(result.replied, ["Shop 0"]);
  assert.deepEqual(result.bounced, ["Shop 1", "x@old.example"]);
  assert.ok(calls.length <= 10, `few requests (${calls.length})`);
});

test("bounce notices: the failed address is taken from the header or the notice, never the daemon's own", async () => {
  const notices = [
    { id: "1", snippet: "Delivery incomplete There was a temporary problem delivering your message to late@shop.example.",
      payload: { headers: [{ name: "From", value: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>" }] } },
    { id: "2", snippet: "", payload: { headers: [{ name: "From", value: "postmaster@outlook.com" }, { name: "X-Failed-Recipients", value: "Gone@Shop.example" }] } },
    { id: "3", snippet: "write to hello@shop.example", payload: { headers: [{ name: "From", value: "friend@shop.example" }] } },
  ];
  const request = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/batch/")) {
      return new Response(notices.map((notice) => `--batch_y\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 200 OK\r\n\r\n${JSON.stringify(notice)}\r\n`).join("") + "--batch_y--");
    }
    return json({ messages: notices.map((notice) => ({ id: notice.id })) });
  }) as typeof fetch;
  assert.deepEqual((await inboxBounces("token", Date.now() - 86_400_000, request)).sort(), ["gone@shop.example", "late@shop.example"]);
});

test("evidence: an email of a business that already had its verdict only adds contacts", () => {
  const { changes, contacts, checks } = evidenceFor([place("Brew", { email: "Hello@Brew.example " })],
    [{ id: "b-1", identity: place("Brew").identity, website_verdict: "no_website_found", review_status: "qualified" }]);
  assert.deepEqual(changes, []);
  assert.deepEqual(checks, []);
  assert.ok(contacts.some((contact) => contact.value === "hello@brew.example"));
});

test("replies are found in the inbox too: by conversation or by address, unsubscribes included, automatic replies ignored", async () => {
  const inbox = [
    { id: "a", threadId: "t-9", snippet: "Yes please send examples", payload: { headers: [{ name: "From", value: "Owner <owner@s9.example>" }, { name: "Subject", value: "Re: A website" }] } },
    { id: "b", threadId: "new-thread", snippet: "Please unsubscribe me", payload: { headers: [{ name: "From", value: "boss@s8.example" }, { name: "Subject", value: "Your email" }] } },
    { id: "c", threadId: "t-7", snippet: "I am out of the office until January", payload: { headers: [{ name: "From", value: "x@s7.example" },
      { name: "Subject", value: "Automatic reply: A website" }, { name: "Auto-Submitted", value: "auto-replied" }] } },
  ];
  const batch = (parts: unknown[]) => new Response(parts.map((part, index) =>
    `--batch_x\r\nContent-Type: application/http\r\nContent-ID: <response-m${index}>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(part)}\r\n`).join("") + "--batch_x--",
  { headers: { "Content-Type": "multipart/mixed; boundary=batch_x" } });
  let recorded: Record<string, unknown> = {};
  let asked: Record<string, unknown> = {};
  await run((path, body, url) => {
    if (path === "rpc:scheduler_sender") return json([{ gmail_address: "me@example.org", gmail_token: encrypt("refresh") }]);
    if (path === "rpc:scheduler_threads_to_check") return json([]);
    if (path === "rpc:scheduler_messages_for") {
      asked = body;
      return json([{ id: "m-9", to_email: "owner@s9.example", gmail_thread_id: "t-9" }, { id: "m-8", to_email: "Boss@S8.example", gmail_thread_id: "t-8" },
        { id: "m-7", to_email: "x@s7.example", gmail_thread_id: "t-7" }]);
    }
    if (path === "rpc:scheduler_record_threads") { recorded = body; return json({ replied: ["Shop 9"], unsubscribed: ["Shop 8"], bounced: [] }); }
    if (path.endsWith("/batch/gmail/v1")) return batch(inbox);
    if (path.endsWith("/users/me/messages")) return json(url.includes("in%3Ainbox") && url.includes("-from%3Ame") ? { messages: inbox.map(({ id }) => ({ id })) } : { messages: [] });
  }, (db) => checkConversations(db, schedulerKey()));
  assert.deepEqual(asked.thread_ids, ["t-9", "new-thread"], "the automatic reply is not even looked up");
  assert.deepEqual(recorded.results, [{ id: "m-9", state: "replied" }, { id: "m-8", state: "unsubscribed" }],
    "a reply in its conversation, an unsubscribe sent separately from the same address; the out-of-office counts as nothing");
  assert.ok(isAutoReply([{ name: "Auto-Submitted", value: "auto-replied" }], "Re: A website"));
  assert.ok(isAutoReply([], "Out of Office: A website"));
  assert.ok(!isAutoReply([{ name: "Auto-Submitted", value: "no" }], "Re: A website"));
  assert.ok(!isAutoReply([], "Re: Thank you for your email about the website"), "a real reply whose subject starts with Re: is a reply");
});
