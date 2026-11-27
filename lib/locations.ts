import categories from "../data/categories.json";

export const countryNames = { US: "United States", GB: "United Kingdom", CA: "Canada", AU: "Australia" } as const;
export type CountryCode = keyof typeof countryNames;

// What the original source listed. "Unknown" is not evidence that a business has no website.
export const websiteEvidenceLabels = {
  unknown: "Website unknown (not listed in source)",
  third_party_only: "Third-party profile listed",
  website_candidate: "Website listed in source",
} as const;

// Status after the Overture match and the website check. Only the first three are prospects.
export const prospectLabels = {
  likely_prospect: "No website found (likely prospect)",
  social_only: "Social profile only (prospect)",
  broken_website: "Broken or parked website (prospect)",
  website_upgrade: "Website upgrade (basic free site)",
  needs_review: "Possible website, needs review",
  check_incomplete: "Check incomplete, retrying automatically",
  has_website: "Has a website",
  listed_website: "Website listed, not yet checked",
  closed: "Reported permanently closed",
  unchecked: "Not checked yet",
} as const;
export const prospectStatuses = ["likely_prospect", "social_only", "broken_website"];

// "barber" shares the hairdresser OSM tag, so stored datasets file those businesses under hairdresser.
export const storedCategoryKeys = Object.keys(categories).filter((key) => key !== "barber");

export interface LocationRow {
  country: string; subdivision_code: string | null; subdivision_name: string | null;
  city_id: string | null; city_name: string | null; county_name: string | null; places: number;
}
export interface CityOption { id: string; label: string; subdivision: string | null; places: number }
export interface LocationIndex {
  countries: { code: string; name: string; places: number }[];
  subdivisions: Record<string, { code: string; name: string; places: number }[]>;
  cities: Record<string, CityOption[]>;
}

export function buildLocationIndex(rows: LocationRow[]): LocationIndex {
  const countries = new Map<string, number>();
  const subdivisions = new Map<string, Map<string, { name: string; places: number }>>();
  const cities = new Map<string, Map<string, { name: string; county: string | null; subdivision: string | null; subdivisionName: string | null; places: number }>>();
  for (const row of rows) {
    countries.set(row.country, (countries.get(row.country) ?? 0) + row.places);
    if (row.subdivision_code) {
      const bySub = subdivisions.get(row.country) ?? new Map();
      const current = bySub.get(row.subdivision_code) ?? { name: row.subdivision_name ?? row.subdivision_code, places: 0 };
      current.places += row.places;
      bySub.set(row.subdivision_code, current);
      subdivisions.set(row.country, bySub);
    }
    if (row.city_id && row.city_name) {
      const byCity = cities.get(row.country) ?? new Map();
      const current = byCity.get(row.city_id) ?? { name: row.city_name, county: row.county_name, subdivision: row.subdivision_code,
        subdivisionName: row.subdivision_name, places: 0 };
      current.places += row.places;
      byCity.set(row.city_id, current);
      cities.set(row.country, byCity);
    }
  }
  const index: LocationIndex = { countries: [], subdivisions: {}, cities: {} };
  for (const [code, places] of [...countries].sort(([a], [b]) => a.localeCompare(b))) {
    index.countries.push({ code, name: countryNames[code as CountryCode] ?? code, places });
    index.subdivisions[code] = [...(subdivisions.get(code) ?? new Map())]
      .map(([subCode, value]) => ({ code: subCode, name: value.name, places: value.places }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const list = [...(cities.get(code) ?? new Map())].map(([id, value]) => ({ id, ...value }));
    const multipleSubdivisions = new Set(list.map((city) => city.subdivision)).size > 1;
    const labels = list.map((city) => city.name + (city.county ? " — " + city.county : "") +
      (multipleSubdivisions && city.subdivisionName ? ", " + city.subdivisionName : ""));
    const counts = new Map<string, number>();
    labels.forEach((label) => counts.set(label, (counts.get(label) ?? 0) + 1));
    index.cities[code] = list.map((city, position) => ({
      id: city.id, subdivision: city.subdivision, places: city.places,
      // Same name, county and subdivision is rare but possible: keep them distinct with the source id.
      label: labels[position] + ((counts.get(labels[position]) ?? 0) > 1 ? ` (#${city.id.split(":").pop()})` : ""),
    })).sort((a, b) => a.label.localeCompare(b.label));
  }
  return index;
}

export interface StoredFilters {
  country: string; subdivision: string; city: string; category: string; website: string; prospect: string; q: string; page: number;
  email: string; sort: string;
  // "1": leave out businesses already saved to My leads, ever emailed, or unsubscribed (the new_places view).
  fresh: string;
}
export type Coverage = "no_datasets" | "covered" | "no_data";

const text = (value: unknown, max = 120) => typeof value === "string" ? value.trim().slice(0, max) : "";

// Validate filters against the indexed locations. Incompatible child selections are reset (and reported)
// rather than silently producing an empty or misleading search.
// Pages of 50 a search can reach (10,000 businesses). Deeper pages get slower on the free database (page 400 took
// 6.7 s of its ~8 s limit); with "Only new businesses" saved ones drop out, so new ones keep coming up on page 1.
export const maxStoredPages = 200;

export function resolveFilters(params: Record<string, unknown>, index: LocationIndex) {
  const resets: string[] = [];
  let country = text(params.country, 2).toUpperCase();
  let subdivision = text(params.subdivision, 12);
  let city = text(params.city, 80);
  const category = storedCategoryKeys.includes(text(params.category)) ? text(params.category) : "";
  const website = Object.hasOwn(websiteEvidenceLabels, text(params.website)) ? text(params.website) : "";
  const prospect = text(params.prospect) === "prospects" || Object.hasOwn(prospectLabels, text(params.prospect)) ? text(params.prospect) : "";
  const q = text(params.q, 100);
  const email = params.email === "1" ? "1" : "";
  const fresh = params.fresh === "1" ? "1" : "";
  const sort = params.sort === "name" ? "name" : "";
  const requested = Number(params.page);
  const page = Number.isSafeInteger(requested) && requested >= 1 && requested <= maxStoredPages ? requested : 1;
  let coverage: Coverage = index.countries.length ? "covered" : "no_datasets";

  if (country && !Object.hasOwn(countryNames, country)) {
    country = "";
    resets.push("country");
  }
  if (!country) {
    if (subdivision) resets.push("subdivision");
    if (city) resets.push("city");
    subdivision = "";
    city = "";
  } else if (!index.countries.some((entry) => entry.code === country)) {
    if (coverage === "covered") coverage = "no_data";
    if (subdivision) resets.push("subdivision");
    if (city) resets.push("city");
    subdivision = "";
    city = "";
  } else {
    if (subdivision && !(index.subdivisions[country] ?? []).some((entry) => entry.code === subdivision)) {
      subdivision = "";
      resets.push("subdivision");
    }
    const match = city ? (index.cities[country] ?? []).find((entry) => entry.id === city) : undefined;
    if (city && (!match || (subdivision && match.subdivision !== subdivision))) {
      city = "";
      resets.push("city");
    }
  }
  return { filters: { country, subdivision, city, category, website, prospect, q, page, email, sort, fresh } satisfies StoredFilters, coverage, resets };
}

export function filterQuery(filters: StoredFilters, page = filters.page) {
  const entries = Object.entries({ ...filters, page: String(page) }).filter(([key, value]) => value !== "" && !(key === "page" && value === "1"));
  return new URLSearchParams(entries.map(([key, value]) => [key, String(value)]));
}
