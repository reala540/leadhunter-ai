import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { parseBusinessCsv } from "../lib/discovery";

test("workflow migration enforces approval, suppression, limits, unsubscribe and owner isolation", async () => {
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
    for (const file of ["202611180001_core.sql", "202611180002_osm.sql", "202611180003_workflow.sql", "20261119005739_regenerate_drafts.sql"]) {
      await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
    }
    await db.query("insert into public.profiles (id) values ($1)", [owner]);
    const as = async (id: string) => { await db.exec("reset role; set role authenticated"); await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]); };
    await as(owner);
    const { records } = parseBusinessCsv("name,country,city,category,source_url,email\nFixture,US,Albany,Books,https://example.org/a,owner@example.org", { limit: 5 });
    await db.query("select public.import_businesses($1::jsonb, 1, 0, 0, 'Fixture')", [JSON.stringify(records)]);
    const business = (await db.query<{ id: string }>("select id from public.businesses")).rows[0].id;

    // Review updates are audited; protected columns stay read-only.
    await db.query("update public.businesses set review_status = 'qualified', stage = 'contacted' where id = $1", [business]);
    assert.deepEqual((await db.query("select kind from public.lead_events order by kind")).rows, [{ kind: "review" }, { kind: "stage" }]);
    await assert.rejects(db.query("update public.businesses set name = 'x'"), /permission denied/);
    await assert.rejects(db.query("insert into public.lead_events (owner_id, business_id, kind) values ($1, $2, 'note')", [owner, business]), /permission denied/);

    // Messages start as drafts and cannot jump to sent.
    const insert = (status = "draft") => db.query<{ id: string }>(`insert into public.messages (owner_id,business_id,to_email,subject,body,generated_by,status)
      values ($1,$2,'owner@example.org','Hello','Body','template',$3) returning id`, [owner, business, status]);
    await assert.rejects(insert("approved"), /start as drafts/);
    const draft = (await insert()).rows[0].id;
    assert.deepEqual((await db.query(
      "update public.messages set subject = 'New subject', body = 'New body', generated_by = 'ai' where id = $1 and status = 'draft' returning status, to_email, generated_by",
      [draft],
    )).rows, [{ status: "draft", to_email: "owner@example.org", generated_by: "ai" }]);
    await assert.rejects(db.query("update public.messages set status = 'sent' where id = $1", [draft]), /send workflow/);
    await assert.rejects(db.query("select * from public.claim_message($1)", [draft]), /not approved/);
    await db.query("update public.messages set status = 'approved' where id = $1", [draft]);
    await assert.rejects(db.query("update public.messages set generated_by = 'template' where id = $1", [draft]), /Only drafts can change generation source/);
    await assert.rejects(db.query("update public.messages set body = 'changed' where id = $1", [draft]), /cannot be edited/);
    await assert.rejects(db.query("update public.messages set gmail_thread_id = 'x' where id = $1", [draft]), /permission denied/);

    // Suppression blocks delivery.
    await db.query("insert into public.suppressions (owner_id, email, reason) values ($1, 'owner@example.org', 'manual')", [owner]);
    await assert.rejects(db.query("select * from public.claim_message($1)", [draft]), /suppressed/);
    await db.query("delete from public.suppressions");

    // Claim and finish a delivery; the lead history records it.
    const claimed = (await db.query<{ to_email: string; unsubscribe_token: string }>("select * from public.claim_message($1)", [draft])).rows[0];
    assert.equal(claimed.to_email, "owner@example.org");
    await assert.rejects(db.query("select * from public.claim_message($1)", [draft]), /not approved/);
    await db.query("select public.finish_message($1, true, 'gm1', 'th1', null)", [draft]);
    assert.deepEqual((await db.query("select status, gmail_thread_id from public.messages where id = $1", [draft])).rows, [{ status: "sent", gmail_thread_id: "th1" }]);
    await assert.rejects(db.query("update public.messages set status = 'cancelled' where id = $1", [draft]), /immutable/);
    await db.query("select public.record_reply($1)", [draft]);
    assert.deepEqual((await db.query("select stage from public.businesses")).rows, [{ stage: "replied" }]);

    // Daily limit.
    await db.query("insert into public.owner_settings (owner_id, daily_limit) values ($1, 1)", [owner]);
    const second = (await insert()).rows[0].id;
    await db.query("update public.messages set status = 'approved' where id = $1", [second]);
    await assert.rejects(db.query("select * from public.claim_message($1)", [second]), /Daily sending limit/);

    // Do-not-contact leads cannot be emailed.
    await db.query("update public.owner_settings set daily_limit = 50");
    await db.query("update public.businesses set review_status = 'do_not_contact'");
    await assert.rejects(db.query("select * from public.claim_message($1)", [second]), /excluded/);

    // Anonymous visitors can only unsubscribe with a valid token.
    await db.exec("reset role; set role anon");
    await assert.rejects(db.query("select * from public.messages"), /permission denied/);
    assert.deepEqual((await db.query("select public.unsubscribe($1) as ok", ["cccc1111-1111-4111-8111-111111111111"])).rows, [{ ok: false }]);
    assert.deepEqual((await db.query("select public.unsubscribe($1) as ok", [claimed.unsubscribe_token])).rows, [{ ok: true }]);
    await assert.rejects(db.query("select * from public.claim_message($1)", [second]), /permission denied/);

    // Other users see and change nothing.
    await as(outsider);
    for (const table of ["messages", "suppressions", "lead_events", "owner_settings", "deals", "verification_checks"]) {
      assert.deepEqual((await db.query(`select * from public.${table}`)).rows, [], table);
    }
    await assert.rejects(db.query("insert into public.deals (owner_id,business_id,title,amount_cents,currency) values ($1,$2,'x',1,'USD')", [outsider, business]), /row-level security|violates/);
    await assert.rejects(db.query("select * from public.claim_message($1)", [second]), /Administrator required/);
    const updated = await db.query("update public.businesses set review_status = 'new' returning id");
    assert.equal(updated.rows.length, 0);

    // Deals are audited and closing one stamps the date.
    await as(owner);
    assert.deepEqual((await db.query("select reason from public.suppressions")).rows, [{ reason: "unsubscribed" }]);
    const deal = (await db.query<{ id: string }>("insert into public.deals (owner_id,business_id,title,amount_cents,currency) values ($1,$2,'Site',50000,'USD') returning id", [owner, business])).rows[0].id;
    await db.query("update public.deals set status = 'won' where id = $1", [deal]);
    assert.equal((await db.query<{ closed: boolean }>("select closed_at is not null as closed from public.deals")).rows[0].closed, true);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.lead_events where kind = 'deal'")).rows[0].n, 2);
  } finally {
    await db.close();
  }
});
