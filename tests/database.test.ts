import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { parseBusinessCsv } from "../lib/discovery";

test("migration atomically imports, deduplicates, preserves evidence and enforces access", async () => {
  const db = new PGlite();
  try {
    const owner = "aaaa1111-1111-4111-8111-111111111111";
    const outsider = "bbbb1111-1111-4111-8111-111111111111";
    await db.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${owner}'), ('${outsider}');
    `);
    await db.exec(await readFile("supabase/migrations/202611180001_core.sql", "utf8"));
    await db.exec(await readFile("supabase/migrations/202611180002_osm.sql", "utf8"));
    await db.query("insert into public.profiles (id) values ($1)", [owner]);
    await db.exec("set role anon");
    await assert.rejects(db.query("select * from public.businesses"), /permission denied/);
    await assert.rejects(db.query("select public.reserve_osm_request()"), /permission denied/);
    await db.exec("reset role; set role authenticated");
    const setOwner = (id: string) => db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]);
    const input = [
      "name,country,city,category,source_url,address",
      "Fixture,CA,Ottawa,Books,https://example.org/one,1 Test Road",
      "Fixture,CA,Ottawa,Books,https://example.org/two,1 Test Road",
      "Fixture,CA,Ottawa,Books,https://example.org/three,2 Test Road",
    ].join("\n");
    const { records } = parseBusinessCsv(input, { limit: 10 });
    const run = (rows = records) => db.query("select public.import_businesses($1::jsonb, 3, 0, 0, 'Fixture license')", [JSON.stringify(rows)]);
    await setOwner(outsider);
    await assert.rejects(run(), /Administrator required/);
    await assert.rejects(db.query("select public.reserve_osm_request()"), /Administrator required/);
    await setOwner(owner);
    await assert.rejects(run([records[0], { ...records[1], observation: "invalid" }, records[2]]), /check constraint/);
    assert.deepEqual((await db.query("select id from public.businesses")).rows, []);
    await run();
    await run();
    assert.deepEqual((await db.query("select imported, deduplicated from public.discovery_jobs order by imported desc")).rows,
      [{ imported: 2, deduplicated: 1 }, { imported: 0, deduplicated: 3 }]);
    assert.deepEqual((await db.query("select distinct source_url from public.business_sources order by source_url")).rows,
      ["one", "three", "two"].map((part) => ({ source_url: "https://example.org/" + part })));
    assert.deepEqual((await db.query("select public.reserve_osm_request() as allowed")).rows, [{ allowed: true }]);
    assert.deepEqual((await db.query("select public.reserve_osm_request() as allowed")).rows, [{ allowed: false }]);
    await db.query("select public.import_osm_businesses($1::jsonb, 3, 0, 0)", [JSON.stringify(records)]);
    assert.deepEqual((await db.query("select provider, source_license from public.discovery_jobs where provider = 'openstreetmap'")).rows,
      [{ provider: "openstreetmap", source_license: "OpenStreetMap contributors — Open Database License (ODbL)" }]);
    await assert.rejects(db.query("update public.businesses set name = 'test'"), /permission denied/);
    await assert.rejects(db.query("delete from public.businesses"), /permission denied/);
    await setOwner(outsider);
    assert.deepEqual((await db.query("select id from public.businesses")).rows, []);
    assert.deepEqual((await db.query("select id from public.business_sources")).rows, []);
    await db.exec("reset role");
    await db.query("update public.businesses set name = 'Updated fixture'");
    assert.deepEqual((await db.query("select distinct name from public.businesses")).rows, [{ name: "Updated fixture" }]);
    await db.query("delete from public.businesses");
    assert.deepEqual((await db.query("select id from public.business_sources")).rows, []);
  } finally {
    await db.close();
  }
});
