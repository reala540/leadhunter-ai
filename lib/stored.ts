import type { requireAdmin } from "./auth";
import { normalizeBusinessRecords } from "./discovery";
import { buildLocationIndex, countryNames, prospectStatuses, type LocationIndex, type LocationRow, type StoredFilters } from "./locations";

type Db = Awaited<ReturnType<typeof requireAdmin>>;
export const storedPageSize = 50;
export const placeColumns = "id,dataset_id,source,source_id,source_url,identity,name,category,country,subdivision_code,subdivision_name," +
  "county_name,city_id,city_name,address,phone,email,website,website_status,observed_at,overture_name,overture_websites,overture_socials," +
  "overture_status,overture_checked_at,web_status,web_url,web_reason,web_checked_at,prospect_status,overture_phones,overture_emails,has_email,contact_rank," +
  "web_improvements,research_status,research_url,research_note,research_at,research_requested_at";

export interface Place {
  id: string; dataset_id: string; source: string; source_id: string; source_url: string; identity: string; name: string;
  category: string; country: string; subdivision_code: string | null; subdivision_name: string | null; county_name: string | null;
  city_id: string | null; city_name: string | null; address: string; phone: string | null; email: string | null;
  website: string | null; website_status: string; observed_at: string;
  overture_name: string | null; overture_websites: string[] | null; overture_socials: string[] | null; overture_status: string | null;
  overture_checked_at: string | null; web_status: string | null; web_url: string | null; web_reason: string | null;
  web_checked_at: string | null; prospect_status: string; overture_phones: string[] | null; overture_emails: string[] | null;
  has_email: boolean; contact_rank: number; web_improvements: string[] | null;
  research_status: "website" | "none" | "unsure" | null; research_url: string | null; research_note: string | null;
  research_at: string | null; research_requested_at: string | null;
}
export interface Dataset {
  id: string; source: string; region: string; region_name: string; status: string; record_count: number;
  source_timestamp: string | null; license: string; attribution: string; started_at: string; finished_at: string | null; error: string | null;
}

// Filters are applied in the database before pagination; every filter maps to an indexed column.
interface Filterable { eq(column: string, value: string | boolean): Filterable; ilike(column: string, value: string): Filterable; in(column: string, values: string[]): Filterable }
// Where to search: only businesses you have not dealt with yet, or all of them.
export const placesView = (filters: StoredFilters) => filters.fresh === "1" ? "new_places" : "active_places";

export function applyStoredFilters<T>(query: T, filters: StoredFilters): T {
  let result = query as unknown as Filterable;
  if (filters.country) result = result.eq("country", filters.country);
  if (filters.subdivision) result = result.eq("subdivision_code", filters.subdivision);
  if (filters.city) result = result.eq("city_id", filters.city);
  if (filters.category) result = result.eq("category", filters.category);
  if (filters.website) result = result.eq("website_status", filters.website);
  if (filters.email) result = result.eq("has_email", true);
  if (filters.prospect === "prospects") result = result.in("prospect_status", prospectStatuses);
  else if (filters.prospect) result = result.eq("prospect_status", filters.prospect);
  if (filters.q) result = result.ilike("name", "%" + filters.q.replace(/[\\%_]/g, "\\$&") + "%");
  return result as unknown as T;
}

// Default order: businesses you can email first, then phone, then social profile; within each,
// the strongest prospects first. "name" sorts alphabetically.
interface Orderable { order(column: string, options?: { ascending?: boolean }): Orderable }
export function orderStored<T>(query: T, filters: StoredFilters): T {
  const ordered = query as unknown as Orderable;
  const result = filters.sort === "name" ? ordered.order("name").order("id")
    : ordered.order("contact_rank").order("prospect_rank").order("name").order("id");
  return result as unknown as T;
}

// Countries and states from a small summary; cities only for one state (the chosen one, or the state of a
// chosen city). Keeps Discover fast no matter how many states are stored.
export async function loadLocationIndex(db: Db, subdivision = "", city = ""): Promise<LocationIndex> {
  const { data: summary, error } = await db.from("place_subdivisions").select("country,subdivision_code,subdivision_name,places").order("country");
  if (error) throw new Error("Could not load indexed locations");
  let state = subdivision;
  if (!state && city) {
    const { data } = await db.from("place_locations").select("subdivision_code").eq("city_id", city).limit(1).maybeSingle();
    state = data?.subdivision_code ?? "";
  }
  const index: LocationIndex = { countries: [], subdivisions: {}, cities: {} };
  const totals = new Map<string, number>();
  for (const row of summary as LocationRow[]) totals.set(row.country, (totals.get(row.country) ?? 0) + row.places);
  for (const [code, places] of [...totals].sort(([a], [b]) => a.localeCompare(b))) {
    index.countries.push({ code, name: countryNames[code as keyof typeof countryNames] ?? code, places });
    index.subdivisions[code] = (summary as LocationRow[]).filter((row) => row.country === code && row.subdivision_code)
      .map((row) => ({ code: row.subdivision_code!, name: row.subdivision_name ?? row.subdivision_code!, places: row.places }))
      .sort((a, b) => a.name.localeCompare(b.name));
    index.cities[code] = [];
  }
  if (state) Object.assign(index.cities, (await loadCities(db, state)).cities);
  return index;
}

export async function loadCities(db: Db, subdivision: string) {
  const rows: LocationRow[] = [];
  for (let offset = 0; offset < 10_000; offset += 1000) {
    const { data, error } = await db.from("place_locations")
      .select("country,subdivision_code,subdivision_name,city_id,city_name,county_name,places")
      .eq("subdivision_code", subdivision).not("city_id", "is", null).order("city_id").order("county_name").range(offset, offset + 999);
    if (error) throw new Error("Could not load cities");
    rows.push(...(data as LocationRow[]));
    if (data.length < 1000) break;
  }
  return buildLocationIndex(rows);
}

export async function loadDatasets(db: Db) {
  const { data, error } = await db.from("datasets").select("id,source,region,region_name,status,record_count,source_timestamp,license,attribution,started_at,finished_at,error")
    .order("started_at", { ascending: false }).limit(200);
  if (error) throw new Error("Could not load datasets");
  return data as Dataset[];
}

export const sourceLabels: Record<string, string> = { osm_extract: "OpenStreetMap (Geofabrik extract)", overture: "Overture Maps Places", osm: "OpenStreetMap" };

// Convert catalogue rows into lead records with the same identity rules as live discovery.
export function placesToLeadRecords(places: Place[], datasets: Map<string, Dataset>) {
  const rows = places.map((place) => ({
    name: place.name, country: place.country, region: place.subdivision_name ?? "",
    city: place.city_name ?? place.county_name ?? place.subdivision_name ?? "",
    category: place.category.replaceAll("_", " "), address: place.address, phone: place.phone ?? "", email: place.email ?? "",
    website: place.website ?? "", source_url: place.source_url, source_id: place.source_id,
  }));
  const result = normalizeBusinessRecords(rows, { limit: 500 }, false);
  const bySourceId = new Map(places.map((place) => [place.source_id, place]));
  const records = result.records.map((record) => {
    const place = bySourceId.get(record.source_id)!;
    const dataset = datasets.get(place.dataset_id);
    return { ...record, county: place.county_name ?? "", provider: place.source, dataset_observed_at: place.observed_at,
      dataset_attribution: dataset?.attribution ?? "" };
  });
  return { ...result, records };
}

export interface EnrichmentRun { kind: string; region: string; release: string | null; status: string; processed: number; summary: Record<string, unknown>; started_at: string; finished_at: string | null; error: string | null }
export async function loadEnrichment(db: Db) {
  const [runs, counts] = await Promise.all([
    db.from("enrichment_runs").select("kind,region,release,status,processed,summary,started_at,finished_at,error").order("started_at", { ascending: false }).limit(10),
    db.from("prospect_counts").select("prospect_status,places,with_email"),
  ]);
  const totals: Record<string, number> = {};
  let withEmail = 0;
  for (const row of counts.data ?? []) {
    totals[row.prospect_status] = (totals[row.prospect_status] ?? 0) + row.places;
    if (!["has_website", "closed", "listed_website"].includes(row.prospect_status)) withEmail += row.with_email;
  }
  return { runs: (runs.data ?? []) as EnrichmentRun[], counts: totals, withEmail };
}
