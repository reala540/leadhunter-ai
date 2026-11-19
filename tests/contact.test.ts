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
