import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { callScript, channelOutcomes, isFacebook, socialLabel, socialMessage } from "../lib/contact";
import { parseBusinessCsv } from "../lib/discovery";

const facts = { name: "Arboretum Nails & Spa", city: "Austin", category: "beauty salon", verdict: "third_party_only",
  senderName: "Sam", senderBusiness: "Sam Sites", offer: "I build simple websites for local businesses and can make you a free preview." };

test("call scripts and social messages use the verified facts and the saved offer", () => {
  const script = callScript(facts);
  assert.match(script, /^Hi, is this Arboretum Nails & Spa\? My name is Sam from Sam Sites/);
  assert.match(script, /social media, but I couldn't find a website of your own/);
  assert.match(script, /free preview/);
  assert.match(script, /not to be contacted/);
  const message = socialMessage({ ...facts, verdict: "no_website_found" });
  assert.match(message, /couldn't find a website for you/);
  assert.match(message, /Thanks, Sam — Sam Sites$/);
  assert.match(callScript({ ...facts, senderName: "", offer: "" }), /\[your name\][\s\S]*free preview/, "sensible defaults before Settings are filled in");
  assert.equal(isFacebook("https://www.facebook.com/123"), true);
  assert.equal(isFacebook("https://instagram.com/x"), false);
  assert.equal(socialLabel("https://m.facebook.com/x"), "Facebook");
  assert.ok(channelOutcomes.phone.includes("do_not_contact") && channelOutcomes.social.includes("do_not_contact"));
});

test("logging calls and messages records history, moves the stage forward and honours do-not-contact", async () => {
  const db = new PGlite();
  try {
    const owner = "aaaa1111-1111-4111-8111-111111111111";
    const outsider = "bbbb1111-1111-4111-8111-111111111111";
    await db.exec(`
      create role authenticated; create role anon; create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to authenticated, anon;
      insert into auth.users values ('${owner}'), ('${outsider}');
    `);
    for (const file of (await readdir("supabase/migrations")).sort()) await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
    await db.query("insert into public.profiles (id) values ($1)", [owner]);
    await db.exec("set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [owner]);
    const { records } = parseBusinessCsv("name,country,city,category,source_url\nA,US,Austin,cafe,https://e.org/a\nB,US,Austin,cafe,https://e.org/b", { limit: 5 });
    await db.query("select public.import_businesses($1::jsonb, 2, 0, 0, 'x')", [JSON.stringify(records)]);
    const ids = Object.fromEntries((await db.query<{ id: string; name: string }>("select id, name from public.businesses")).rows.map((row) => [row.name, row.id]));

    await db.query("insert into public.business_contacts (owner_id, business_id, kind, value, source) values ($1, $2, 'social', 'https://www.facebook.com/123', 'overture')", [owner, ids.A]);
    const log = (business: string, channel: string, outcome: string) =>
      db.query("insert into public.contact_attempts (owner_id, business_id, channel, outcome) values ($1, $2, $3, $4)", [owner, business, channel, outcome]);
    const stage = async (business: string) => (await db.query<{ stage: string; review_status: string }>("select stage, review_status from public.businesses where id = $1", [business])).rows[0];

    await log(ids.A, "phone", "no_answer");
    assert.equal((await stage(ids.A)).stage, "contacted");
    await log(ids.A, "social", "interested");
    assert.equal((await stage(ids.A)).stage, "interested");
    await log(ids.A, "phone", "voicemail");
    assert.equal((await stage(ids.A)).stage, "interested", "the stage never moves backwards");
    await log(ids.B, "phone", "do_not_contact");
    assert.deepEqual(await stage(ids.B), { stage: "lost", review_status: "do_not_contact" });
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.lead_events where kind = 'outreach'")).rows[0].n, 4);
    await assert.rejects(log(ids.A, "carrier pigeon", "sent"), /check constraint/);
    await assert.rejects(db.query("update public.contact_attempts set outcome = 'interested'"), /permission denied/, "history cannot be rewritten");

    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [outsider]);
    assert.deepEqual((await db.query("select * from public.contact_attempts")).rows, []);
    await assert.rejects(log(ids.A, "phone", "interested"), /row-level security|violates/);
  } finally {
    await db.close();
  }
});

test("email-first ordering ranks leads by how they can be reached, then by prospect strength", async () => {
  const db = new PGlite();
  try {
    const owner = "aaaa1111-1111-4111-8111-111111111111";
    await db.exec(`
      create role authenticated; create role anon; create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to authenticated, anon;
      insert into auth.users values ('${owner}');
    `);
    for (const file of (await readdir("supabase/migrations")).sort()) await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
    await db.query("insert into public.profiles (id) values ($1)", [owner]);
    await db.exec("set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [owner]);
    const csv = ["name,country,city,category,source_url,email,phone,website",
      "Phone Only,US,Austin,cafe,https://e.org/1,,5125550100,",
      "Nothing,US,Austin,cafe,https://e.org/2,,,",
      "Social Only,US,Austin,cafe,https://e.org/3,,,https://facebook.com/s",
      "Has Email,US,Austin,cafe,https://e.org/4,owner@example.org,,",
      "Added Email,US,Austin,cafe,https://e.org/5,,,"].join("\n");
    const { records } = parseBusinessCsv(csv, { limit: 10 });
    await db.query("select public.import_businesses($1::jsonb, 5, 0, 0, 'x')", [JSON.stringify(records)]);
    const added = (await db.query<{ id: string }>("select id from public.businesses where name = 'Added Email'")).rows[0].id;
    await db.query("insert into public.business_contacts (owner_id, business_id, kind, value, source) values ($1, $2, 'email', 'hi@example.org', 'manual')", [owner, added]);
    await db.query("update public.businesses set website_verdict = 'no_website_found' where name = 'Added Email'");
    const rows = (await db.query<{ name: string; has_email: boolean; contact_rank: number }>(
      "select name, has_email, contact_rank from public.lead_list order by contact_rank, prospect_rank, name")).rows;
    assert.deepEqual(rows.map((row) => row.name), ["Added Email", "Has Email", "Phone Only", "Social Only", "Nothing"]);
    assert.deepEqual(rows.filter((row) => row.has_email).map((row) => row.name), ["Added Email", "Has Email"], "an email added by hand counts");
  } finally {
    await db.close();
  }
});

test("clearing removes unwanted leads, drafts and deals but keeps anything that was emailed", async () => {
  const db = new PGlite();
  try {
    const owner = "aaaa1111-1111-4111-8111-111111111111";
    await db.exec(`
      create role authenticated; create role anon; create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to authenticated, anon;
      insert into auth.users values ('${owner}');
    `);
    for (const file of (await readdir("supabase/migrations")).sort()) await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
    await db.query("insert into public.profiles (id) values ($1)", [owner]);
    await db.exec("set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [owner]);
    const csv = ["name,country,city,category,source_url,email", "Keep Emailed,US,Austin,cafe,https://e.org/1,a@example.org",
      "Drop Draft,US,Austin,cafe,https://e.org/2,b@example.org", "Drop Plain,US,Austin,cafe,https://e.org/3,"].join("\n");
    const { records } = parseBusinessCsv(csv, { limit: 10 });
    await db.query("select public.import_businesses($1::jsonb, 3, 0, 0, 'x')", [JSON.stringify(records)]);
    const ids = Object.fromEntries((await db.query<{ id: string; name: string }>("select id, name from public.businesses")).rows.map((row) => [row.name, row.id]));
    const draft = async (business: string, to: string) => (await db.query<{ id: string }>(
      "insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by) values ($1, $2, $3, 's', 'b', 'template') returning id", [owner, business, to])).rows[0].id;
    const sent = await draft(ids["Keep Emailed"], "a@example.org");
    const dropped = await draft(ids["Drop Draft"], "b@example.org");
    await db.exec("reset role");
    await db.exec("set leadhunter.send = 'on'");
    await db.query("update public.messages set status = 'sent', sent_at = now() where id = $1", [sent]);
    await db.exec("reset leadhunter.send");
    await db.exec("set role authenticated");
    const deal = (await db.query<{ id: string }>("insert into public.deals (owner_id, business_id, title, amount_cents, currency) values ($1, $2, 'Site', 20000, 'USD') returning id",
      [owner, ids["Keep Emailed"]])).rows[0].id;

    const messages = (await db.query<{ r: { removed: number; kept: number } }>("select public.clear_messages($1::uuid[]) as r", [[sent, dropped]])).rows[0].r;
    assert.deepEqual(messages, { removed: 1, kept: 1 }, "a sent email is never deleted");
    const leads = (await db.query<{ r: { removed: number; kept: number } }>("select public.clear_leads($1::uuid[]) as r", [Object.values(ids)])).rows[0].r;
    assert.deepEqual(leads, { removed: 2, kept: 1 }, "an emailed lead is kept so its unsubscribe link keeps working");
    assert.deepEqual((await db.query<{ name: string }>("select name from public.businesses")).rows, [{ name: "Keep Emailed" }]);
    assert.deepEqual((await db.query<{ r: { removed: number } }>("select public.clear_deals($1::uuid[]) as r", [[deal]])).rows[0].r, { removed: 1, kept: 0 });

    await db.query("select set_config('request.jwt.claim.sub', $1, false)", ["bbbb1111-1111-4111-8111-111111111111"]);
    await assert.rejects(db.query("select public.clear_leads($1::uuid[])", [[ids["Keep Emailed"]]]), /Not allowed/, "only the owner can clear");
  } finally {
    await db.close();
  }
});
