import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLeadFilters, parseLeadFilters } from "../lib/lead-filters";
import { buildLocationIndex, filterQuery, resolveFilters, type LocationRow } from "../lib/locations";
import { applyStoredFilters } from "../lib/stored";

const rows: LocationRow[] = [
  { country: "US", subdivision_code: "US-TX", subdivision_name: "Texas", city_id: "osm:relation:1", city_name: "Austin", county_name: "Travis County", places: 40 },
  { country: "US", subdivision_code: "US-TX", subdivision_name: "Texas", city_id: "osm:relation:2", city_name: "Springfield", county_name: "Travis County", places: 3 },
  { country: "US", subdivision_code: "US-TX", subdivision_name: "Texas", city_id: "osm:relation:3", city_name: "Springfield", county_name: "Bexar County", places: 5 },
  { country: "US", subdivision_code: "US-TX", subdivision_name: "Texas", city_id: null, city_name: null, county_name: "Bexar County", places: 7 },
  { country: "US", subdivision_code: null, subdivision_name: null, city_id: null, city_name: null, county_name: null, places: 2 },
  { country: "GB", subdivision_code: "GB-ENG", subdivision_name: "England", city_id: "osm:relation:9", city_name: "Bristol", county_name: null, places: 11 },
];
const index = buildLocationIndex(rows);

test("builds an index with counts and distinct labels for same-named cities", () => {
  assert.deepEqual(index.countries.map((country) => [country.code, country.places]), [["GB", 11], ["US", 57]]);
  assert.deepEqual(index.subdivisions.US.map((entry) => entry.code), ["US-TX"]);
  const springfields = index.cities.US.filter((city) => city.label.startsWith("Springfield"));
  assert.deepEqual(springfields.map((city) => city.label), ["Springfield — Bexar County", "Springfield — Travis County"]);
  assert.notEqual(springfields[0].id, springfields[1].id);
});

test("Any Country searches everything and clears narrower selections", () => {
  const result = resolveFilters({ country: "", subdivision: "US-TX", city: "osm:relation:1", category: "cafe" }, index);
  assert.deepEqual([result.filters.country, result.filters.subdivision, result.filters.city, result.filters.category], ["", "", "", "cafe"]);
  assert.deepEqual(result.resets, ["subdivision", "city"]);
  assert.equal(result.coverage, "covered");
});

test("country-wide search keeps records without a subdivision, and incompatible children are reset", () => {
  const countryWide = resolveFilters({ country: "us" }, index);
  assert.deepEqual([countryWide.filters.country, countryWide.filters.subdivision, countryWide.filters.city], ["US", "", ""]);
  const recorded: [string, string][] = [];
  const recorder = { eq(column: string, value: string) { recorded.push([column, value]); return this; }, ilike() { return this; } };
  applyStoredFilters(recorder, countryWide.filters);
  assert.deepEqual(recorded, [["country", "US"]], "no subdivision filter, so records with a missing subdivision are included");

  const wrongCountry = resolveFilters({ country: "GB", subdivision: "US-TX", city: "osm:relation:1" }, index);
  assert.deepEqual([wrongCountry.filters.subdivision, wrongCountry.filters.city], ["", ""]);
  assert.deepEqual(wrongCountry.resets, ["subdivision", "city"]);

  const cityInOtherSubdivision = resolveFilters({ country: "US", subdivision: "US-TX", city: "osm:relation:9" }, index);
  assert.equal(cityInOtherSubdivision.filters.city, "");
  assert.deepEqual(cityInOtherSubdivision.resets, ["city"]);

  const valid = resolveFilters({ country: "US", subdivision: "US-TX", city: "osm:relation:3", website: "unknown", page: "2" }, index);
  assert.deepEqual(valid.resets, []);
  assert.equal(valid.filters.page, 2);
  recorded.length = 0;
  applyStoredFilters(recorder, valid.filters);
  assert.deepEqual(recorded, [["country", "US"], ["subdivision_code", "US-TX"], ["city_id", "osm:relation:3"], ["website_status", "unknown"]]);
});

test("distinguishes a location without indexed data from no datasets at all", () => {
  assert.equal(resolveFilters({ country: "CA" }, index).coverage, "no_data");
  assert.equal(resolveFilters({ country: "ZZ" }, index).filters.country, "");
  assert.equal(resolveFilters({}, buildLocationIndex([])).coverage, "no_datasets");
  assert.equal(resolveFilters({ country: "US" }, buildLocationIndex([])).coverage, "no_datasets", "no datasets takes precedence over a missing country");
  assert.equal(resolveFilters({ category: "barber" }, index).filters.category, "", "barber is filed under hairdresser in stored data");
  assert.equal(resolveFilters({ page: "999" }, index).filters.page, 1, "pages are bounded");
});

test("filters round-trip into the URL used for pagination and export", () => {
  const { filters } = resolveFilters({ country: "US", subdivision: "US-TX", category: "cafe", page: "3" }, index);
  assert.equal(filterQuery(filters).toString(), "country=US&subdivision=US-TX&category=cafe&page=3");
  assert.equal(filterQuery(filters, 1).toString(), "country=US&subdivision=US-TX&category=cafe");
});

test("lead list and lead export share one filter definition", () => {
  const filters = parseLeadFilters({ region: " Texas ", source: "unknown", verdict: "prospects", review: "qualified", country: "XX", stage: "bogus" });
  assert.deepEqual([filters.region, filters.source, filters.verdict, filters.review, filters.country, filters.stage], ["Texas", "unknown", "prospects", "qualified", "", ""]);
  const calls: string[] = [];
  const recorder = {
    eq(column: string, value: string) { calls.push(`eq ${column} ${value}`); return this; },
    ilike(column: string, value: string) { calls.push(`ilike ${column} ${value}`); return this; },
    in(column: string, values: string[]) { calls.push(`in ${column} ${values.length}`); return this; },
    not(column: string) { calls.push(`not ${column}`); return this; },
  };
  applyLeadFilters(recorder, filters);
  assert.deepEqual(calls, ["ilike region Texas", "eq website_status unknown", "in website_verdict 4", "eq review_status qualified"]);
});

test("lead views for just-saved and saved-today businesses", async () => {
  const { parseLeadFilters, applyLeadFilters } = await import("../lib/lead-filters");
  const id = "cccc1111-1111-4111-8111-111111111111";
  const batch = parseLeadFilters({ batch: id + ",not-an-id," + id.replace("c", "d") });
  assert.equal(batch.batch, id + "," + id.replace("c", "d"), "only valid save ids are kept");
  assert.equal(batch.sort, "discovered_at", "newest first when looking at a save");
  assert.equal(parseLeadFilters({}).sort, "contact");
  assert.equal(parseLeadFilters({ saved: "yesterday" }).saved, "");
  const calls: string[] = [];
  const fake: Record<string, (...args: string[]) => unknown> = {
    gte: (column, value) => { calls.push(column + ">=" + value.slice(11)); return fake; },
    eq: (column, value) => { calls.push(column + "=" + value); return fake; },
    not: (column, operator, value) => { calls.push(`${column} not ${operator} ${value}`); return fake; },
    or: (filter) => { calls.push("or " + filter); return fake; },
  };
  applyLeadFilters(fake as never, parseLeadFilters({ saved: "today" }));
  assert.deepEqual(calls, ["stage=prospect", "review_status not in (poor_fit,do_not_contact)", "discovered_at>=00:00:00.000Z"],
    "to-do views leave out leads already emailed or finished");
  calls.length = 0;
  applyLeadFilters(fake as never, parseLeadFilters({ done: "1" }));
  assert.deepEqual(calls, ["or stage.neq.prospect,review_status.in.(poor_fit,do_not_contact)"], "Done shows only finished leads");
  const { isDone } = await import("../lib/lead-filters");
  assert.equal(isDone({ stage: "contacted", review_status: "qualified" }), true);
  assert.equal(isDone({ stage: "prospect", review_status: "do_not_contact" }), true);
  assert.equal(isDone({ stage: "prospect", review_status: "qualified" }), false);
});

test("leads picked on the deep research page open together in My leads", async () => {
  const { parseLeadFilters } = await import("../lib/lead-filters");
  const id = "cccc1111-1111-4111-8111-111111111111";
  const filters = parseLeadFilters({ pick: id + ",not-an-id," + id.replace("c", "e") });
  assert.equal(filters.pick, id + "," + id.replace("c", "e"), "only valid lead ids are kept");
  assert.equal(filters.sort, "discovered_at");
});

test("Any Country applies no location filter at all, and pages go up to 200", () => {
  const anywhere = resolveFilters({ country: "", page: "200" }, index);
  const recorded: [string, string][] = [];
  const recorder = { eq(column: string, value: string) { recorded.push([column, value]); return this; }, ilike() { return this; } };
  applyStoredFilters(recorder, anywhere.filters);
  assert.deepEqual(recorded, [], "every country, state and city");
  assert.equal(anywhere.filters.page, 200);
  assert.equal(resolveFilters({ country: "", page: "201" }, index).filters.page, 1, "beyond the last page starts again at 1");
});
