import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalizeBusinessRecords } from "../lib/discovery";

const owner = "aaaa1111-1111-4111-8111-111111111111";
const outsider = "bbbb1111-1111-4111-8111-111111111111";
const identity = (url: string) => createHash("sha256").update(JSON.stringify(["osm", url])).digest("hex");

async function setup() {
  const db = new PGlite();
  await db.exec(`
    create role authenticated; create role anon; create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    grant usage on schema auth to authenticated, anon;
    insert into auth.users values ('${owner}'), ('${outsider}');
  `);
  for (const file of ["202611180001_core.sql", "202611180002_osm.sql", "202611180003_workflow.sql", "202611180004_datasets.sql", "202611180005_prospects.sql"]) {
    await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
  }
  await db.query("insert into public.profiles (id) values ($1)", [owner]);
  return db;
}

async function load(db: PGlite, count: number, prefix = "") {
  const dataset = (await db.query<{ id: string }>(`insert into public.datasets (source, region, region_name, source_url, license, attribution)
    values ('osm_extract', 'us-texas', 'Texas', 'https://download.geofabrik.de/north-america/us/texas-latest.osm.pbf',
      'ODbL 1.0', '© OpenStreetMap contributors') returning id`)).rows[0].id;
  for (let index = 0; index < count; index++) {
    const url = `https://www.openstreetmap.org/node/${index + 1}`;
    await db.query(`insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country,
        subdivision_code, subdivision_name, county_name, city_id, city_name, website_status, observed_at, phone)
      values ($1, 'osm', $2, $3, $4, $5, $6, 'US', 'US-TX', 'Texas', 'Travis County', $7, $8, 'unknown', now(), '+15125550100')`,
      [dataset, "node/" + (index + 1), url, identity(url), prefix + "Cafe " + index, index % 2 ? "cafe" : "bakery",
        index < 3 ? "osm:relation:1" : null, index < 3 ? "Austin" : null]);
  }
  return dataset;
}

test("dataset refresh is atomic and never replaces good data with an empty or truncated load", async () => {
  const db = await setup();
  try {
    const first = await load(db, 6);
    assert.deepEqual((await db.query("select public.activate_dataset($1) as n", [first])).rows, [{ n: 6 }]);

    const truncated = await load(db, 2, "New ");
    await assert.rejects(db.query("select public.activate_dataset($1)", [truncated]), /less than/);
    await db.query("select public.fail_dataset($1, 'truncated download')", [truncated]);
    const empty = (await db.query<{ id: string }>(`insert into public.datasets (source, region, region_name, source_url, license, attribution)
      values ('osm_extract', 'us-texas', 'Texas', 'x', 'ODbL 1.0', 'osm') returning id`)).rows[0].id;
    await assert.rejects(db.query("select public.activate_dataset($1)", [empty]), /empty dataset/);

    const statuses = (await db.query<{ status: string; n: number }>("select status, count(*)::int as n from public.datasets group by status order by status")).rows;
    assert.deepEqual(statuses, [{ status: "active", n: 1 }, { status: "failed", n: 1 }, { status: "loading", n: 1 }]);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.active_places")).rows[0].n, 6);

    const replacement = await load(db, 5, "Fresh ");
    await db.query("select public.activate_dataset($1)", [replacement]);
    assert.deepEqual((await db.query("select distinct left(name, 6) as prefix from public.active_places")).rows, [{ prefix: "Fresh " }]);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.places where dataset_id = $1", [first])).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("only administrators read the catalogue, nobody else writes it, and saving deduplicates leads", async () => {
  const db = await setup();
  try {
    const dataset = await load(db, 4);
    await db.query("select public.activate_dataset($1)", [dataset]);
    await db.exec("set role anon");
    await assert.rejects(db.query("select * from public.active_places"), /permission denied/);
    await db.exec("reset role; set role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [outsider]);
    assert.deepEqual((await db.query("select * from public.active_places")).rows, []);
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [owner]);
    await assert.rejects(db.query("insert into public.datasets (source, region, region_name, source_url, license, attribution) values ('overture','x1','x','x','x','x')"), /permission denied/);
    await assert.rejects(db.query("select public.activate_dataset($1)", [dataset]), /permission denied/);
    await assert.rejects(db.query("delete from public.places"), /permission denied/);

    assert.deepEqual((await db.query("select distinct prospect_status from public.active_places")).rows, [{ prospect_status: "unchecked" }],
      "no business is a prospect before it has been checked");
    await assert.rejects(db.query("insert into public.place_checks (identity) values (repeat('a', 64))"), /permission denied/);
    const locations = (await db.query("select city_name, places from public.place_locations order by city_name nulls last")).rows;
    assert.deepEqual(locations, [{ city_name: "Austin", places: 3 }, { city_name: null, places: 1 }]);

    const places = (await db.query<{ name: string; source_url: string; source_id: string; identity: string }>(
      "select name, source_url, source_id, identity from public.active_places order by name")).rows;
    const { records } = normalizeBusinessRecords(places.map((place) => ({ ...place, country: "US", city: "Austin", category: "cafe" })), { limit: 10 }, false);
    assert.deepEqual(records.map((record) => record.identity), places.map((place) => place.identity), "catalogue identity matches the lead identity");
    const save = () => db.query("select public.import_stored_businesses($1::jsonb, $2, 0, 0, 'ODbL', 'osm_extract') as job", [JSON.stringify(records), records.length]);
    await save();
    await save();
    assert.deepEqual((await db.query("select provider, imported, deduplicated from public.discovery_jobs order by imported desc")).rows,
      [{ provider: "osm_extract", imported: 4, deduplicated: 0 }, { provider: "osm_extract", imported: 0, deduplicated: 4 }]);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.businesses")).rows[0].n, 4);
    await assert.rejects(db.query("select public.import_stored_businesses($1::jsonb, 1, 0, 0, 'x', 'google')", [JSON.stringify(records.slice(0, 1))]), /Unknown provider/);
  } finally {
    await db.close();
  }
});
