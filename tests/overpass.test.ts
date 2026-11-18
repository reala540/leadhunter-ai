import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverOsm, overpassQuery, overpassUrl, parseOsmSearch } from "../lib/overpass";
import { evidenceScore } from "../lib/discovery";

const search = parseOsmSearch({ country: "CA", city: "Ottawa", category: "bakery", limit: 50 });
assert.ok(search.success);

const boundary = { type: "relation", id: 1 };
const bakery = { type: "node", id: 2, tags: {
  name: "Fixture Bakery", shop: "bakery", "contact:phone": "+1 613 555 0100",
  "contact:email": "OWNER@example.org", website: "https://example.org",
  "addr:housenumber": "12", "addr:street": "Test Street",
} };
const fixture = (elements: unknown[], remark?: string): typeof fetch => async () => Response.json({ elements, remark });

test("Overpass query uses the selected country, exact city, category and cap", () => {
  const query = overpassQuery(search.data);
  assert.match(query, /ISO3166-1"="CA"/);
  assert.match(query, /"name"="Ottawa"/);
  assert.match(query, /"shop"="bakery"/);
  assert.match(query, /out tags 50;/);
  assert.equal(parseOsmSearch({ ...search.data, city: 'x"; out;' }).success, false);
  assert.equal(parseOsmSearch({ ...search.data, limit: 101 }).success, false);
});

test("imports OSM evidence and public contacts with a stable identity across tag changes", async () => {
  const result = await discoverOsm(search.data, async (url, init) => {
    assert.equal(url, overpassUrl);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.method, "POST");
    return Response.json({ elements: [boundary, bakery] });
  });
  const lead = result.records[0];
  assert.equal(result.scanned, 1);
  assert.equal(lead.source_url, "https://www.openstreetmap.org/node/2");
  assert.equal(lead.phone, "+16135550100");
  assert.equal(lead.email, "owner@example.org");
  assert.equal(lead.website_status, "website_candidate");
  assert.equal(evidenceScore({ ...lead, website_status: "website_candidate" }), 4);
  const updated = { ...bakery, tags: { ...bakery.tags, name: "Fixture II", "contact:email": "unusable" } };
  const second = (await discoverOsm(search.data, fixture([boundary, updated]))).records[0];
  assert.equal(second.identity, lead.identity);
  assert.notEqual(second.observation, lead.observation);
  assert.equal(second.email, null);
});

test("handles zero businesses, missing or ambiguous city boundaries and unavailable provider responses", async () => {
  assert.deepEqual(await discoverOsm(search.data, fixture([boundary])), { records: [], scanned: 0, invalid: 0, excluded: 0 });
  await assert.rejects(discoverOsm(search.data, fixture([])), /No city boundary/);
  await assert.rejects(discoverOsm(search.data, fixture([boundary, { type: "relation", id: 3 }])), /Multiple city boundaries/);
  await assert.rejects(discoverOsm(search.data, fixture([boundary], "partial result")), /incomplete response/);
  await assert.rejects(discoverOsm(search.data, async () => new Response(null, { status: 429 })), /rate-limited/);
  await assert.rejects(discoverOsm(search.data, async () => new Response("x".repeat(1_048_577))), /too much data/);
});

test("outbound requests use only fetch options supported by Cloudflare Workers", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  for (const dir of ["lib", "app"]) {
    for (const entry of await readdir(dir, { recursive: true })) {
      if (!/\.tsx?$/.test(String(entry))) continue;
      const source = await readFile(dir + "/" + entry, "utf8");
      assert.doesNotMatch(source, /redirect:\s*["']error["']/, dir + "/" + entry + " uses redirect: \"error\", which Workers rejects");
    }
  }
  await assert.rejects(discoverOsm(search.data, async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } })),
    /could not complete/);
});

test("falls back to other public Overpass instances and reports each failure", async () => {
  const tried: string[] = [];
  const result = await discoverOsm(search.data, async (url) => {
    tried.push(new URL(String(url)).hostname);
    if (tried.length === 1) throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" });
    if (tried.length === 2) return new Response(null, { status: 504 });
    return Response.json({ elements: [boundary, bakery] });
  });
  assert.deepEqual(tried, ["overpass-api.de", "overpass.private.coffee", "overpass.kumi.systems"]);
  assert.equal(result.records.length, 1);
  await assert.rejects(discoverOsm(search.data, async () => { throw new TypeError("fetch failed"); }),
    /could not complete.*overpass-api\.de: fetch failed.*overpass\.kumi\.systems: fetch failed/);
});
