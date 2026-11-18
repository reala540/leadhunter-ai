import type { requireAdmin } from "./auth";
import { normalizeBusinessRecords } from "./discovery";
import { buildLocationIndex, type LocationRow, type StoredFilters } from "./locations";

type Db = Awaited<ReturnType<typeof requireAdmin>>;
export const storedPageSize = 50;
export const placeColumns = "id,dataset_id,source,source_id,source_url,identity,name,category,country,subdivision_code,subdivision_name," +
  "county_name,city_id,city_name,address,phone,email,website,website_status,observed_at";

export interface Place {
  id: string; dataset_id: string; source: string; source_id: string; source_url: string; identity: string; name: string;
  category: string; country: string; subdivision_code: string | null; subdivision_name: string | null; county_name: string | null;
  city_id: string | null; city_name: string | null; address: string; phone: string | null; email: string | null;
  website: string | null; website_status: string; observed_at: string;
}
export interface Dataset {
  id: string; source: string; region: string; region_name: string; status: string; record_count: number;
  source_timestamp: string | null; license: string; attribution: string; started_at: string; finished_at: string | null; error: string | null;
}

// Filters are applied in the database before pagination; every filter maps to an indexed column.
interface Filterable { eq(column: string, value: string): Filterable; ilike(column: string, value: string): Filterable }
export function applyStoredFilters<T>(query: T, filters: StoredFilters): T {
  let result = query as unknown as Filterable;
  if (filters.country) result = result.eq("country", filters.country);
  if (filters.subdivision) result = result.eq("subdivision_code", filters.subdivision);
  if (filters.city) result = result.eq("city_id", filters.city);
  if (filters.category) result = result.eq("category", filters.category);
  if (filters.website) result = result.eq("website_status", filters.website);
  if (filters.q) result = result.ilike("name", "%" + filters.q.replace(/[\\%_]/g, "\\$&") + "%");
  return result as unknown as T;
}

export async function loadLocationIndex(db: Db) {
  const rows: LocationRow[] = [];
  for (let offset = 0; offset < 50_000; offset += 1000) {
    const { data, error } = await db.from("place_locations")
      .select("country,subdivision_code,subdivision_name,city_id,city_name,county_name,places")
      .order("country").order("subdivision_code").order("city_id").order("county_name").range(offset, offset + 999);
    if (error) throw new Error("Could not load indexed locations");
    rows.push(...(data as LocationRow[]));
    if (data.length < 1000) break;
  }
  return buildLocationIndex(rows);
}

export async function loadDatasets(db: Db) {
  const { data, error } = await db.from("datasets").select("id,source,region,region_name,status,record_count,source_timestamp,license,attribution,started_at,finished_at,error")
    .order("started_at", { ascending: false }).limit(50);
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
