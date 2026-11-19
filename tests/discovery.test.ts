import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeBusinessRecords, parseBusinessCsv, publicLink } from "../lib/discovery";

const header = "name,country,region,city,category,source_url,address,phone,email,website,source_id";
const base = "Fixture Shop,United States,NY,Albany,Bookstore,https://example.org/list,10 Main St,5185550100,OWNER@example.org,example.org,101";
const parse = (rows: string, limit = 100) => parseBusinessCsv(header + "\n" + rows, { limit });

test("parses permitted CSV evidence and normalizes public contacts", () => {
  const result = parse(base);
  assert.equal(result.scanned, 1);
  assert.equal(result.invalid, 0);
  const [lead] = result.records;
  assert.equal(lead.country, "US");
  assert.equal(lead.phone, "+15185550100");
  assert.equal(lead.email, "owner@example.org");
  assert.equal(lead.source_url, "https://example.org/list");
  assert.equal(lead.source_id, "101");
  assert.equal(lead.website_status, "website_candidate");
  assert.ok(!Object.hasOwn(lead, "confidence"));
});

test("rejects invalid CSV and skips invalid individual records", () => {
  assert.throws(() => parseBusinessCsv('name,name\nA,B', { limit: 100 }), /unique headers/);
  assert.throws(() => parse(base, 0), /limit/);
  assert.equal(parse(base.replace("OWNER@example.org", "invalid")).invalid, 1);
  assert.equal(parse(base.replace("United States", "constructor")).invalid, 1);
});

test("uses conservative identities and retains separate source observations", () => {
  const [first, second, third] = parse([base, base.replace("/list", "/other"), base.replace("10 Main St", "12 Main St")].join("\n")).records;
  assert.equal(first.identity, second.identity);
  assert.notEqual(first.observation, second.observation);
  assert.notEqual(first.identity, third.identity);
});

test("classifies supplied website evidence and never equates missing URLs with absence", () => {
  const social = base.replace(",example.org,", ",https://www.facebook.com/fixtures,");
  const missing = base.replace(",example.org,", ",,");
  assert.deepEqual(parse([social, missing].join("\n")).records.map((row) => row.website_status), ["third_party_only", "unknown"]);
  for (const url of ["javascript:alert(1)", "http://127.0.0.1", "http://[::1]", "https://a.local", "https://u:p@example.org"]) {
    assert.equal(publicLink(url), null);
  }
});

test("applies discovery filters and counts skipped rows", () => {
  const input = header + "\n" + base + "\n" + base.replace("Albany", "Buffalo");
  const result = parseBusinessCsv(input, { limit: 1, country: "US", city: "alban", hasEmail: true, hasPhone: true });
  assert.equal(result.records.length, 1);
  assert.equal(result.excluded, 1);
  assert.equal(result.scanned, 2);
});

test("Overture catalogue records keep the identity the importer gave them", async () => {
  const { createHash } = await import("node:crypto");
  const { records } = normalizeBusinessRecords([{ name: "Glow Nails", country: "US", region: "Texas", city: "Austin", category: "beauty salon",
    source_url: "https://explore.overturemaps.org/#17/30.26/-97.74", source_id: "ovt-glow", address: "1 Main St" }], { limit: 5 }, false);
  assert.equal(records[0].identity, createHash("sha256").update(JSON.stringify(["overture", "ovt-glow"])).digest("hex"));
});
