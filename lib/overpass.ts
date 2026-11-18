import { z } from "zod";
import { normalizeBusinessRecords } from "./discovery";

export const overpassUrl = "https://overpass-api.de/api/interpreter";
// Public Overpass instances tried in order when the previous one is unreachable, busy or failing.
export const overpassEndpoints = [overpassUrl, "https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
export const osmLicense = "OpenStreetMap contributors — Open Database License (ODbL)";
export const osmCategories = {
  restaurant: ["amenity", "restaurant"],
  cafe: ["amenity", "cafe"],
  bakery: ["shop", "bakery"],
  hairdresser: ["shop", "hairdresser"],
  florist: ["shop", "florist"],
  car_repair: ["shop", "car_repair"],
  dentist: ["amenity", "dentist"],
  fast_food: ["amenity", "fast_food"],
  pub: ["amenity", "pub"],
  veterinary: ["amenity", "veterinary"],
  beauty_salon: ["shop", "beauty"],
  barber: ["shop", "hairdresser"],
  butcher: ["shop", "butcher"],
  clothes: ["shop", "clothes"],
  laundry: ["shop", "laundry"],
  car_wash: ["amenity", "car_wash"],
  gym: ["leisure", "fitness_centre"],
  plumber: ["craft", "plumber"],
  electrician: ["craft", "electrician"],
  carpenter: ["craft", "carpenter"],
  painter: ["craft", "painter"],
  photographer: ["craft", "photographer"],
  tailor: ["craft", "tailor"],
} as const;
export type OsmCategory = keyof typeof osmCategories;

const searchSchema = z.object({
  country: z.enum(["US", "GB", "CA", "AU"]),
  city: z.string().trim().normalize().min(1).max(100).regex(/^[\p{L}\p{M}\d .'’()-]+$/u),
  category: z.enum(Object.keys(osmCategories) as [OsmCategory, ...OsmCategory[]]),
  limit: z.number().int().min(1).max(100),
  target: z.enum(["no_website", "all"]).default("no_website"),
});

type Search = z.infer<typeof searchSchema>;
export function parseOsmSearch(input: unknown) {
  return searchSchema.safeParse(input);
}

export function overpassQuery(search: Search) {
  const [key, value] = osmCategories[search.category];
  // Look the city up by name through the tag index first, then keep only boundaries inside the
  // country. Admin levels 5–10 are cities, districts and towns; states and provinces (level 4) are excluded.
  return `[out:json][timeout:25][maxsize:33554432];
area["ISO3166-1"="${search.country}"]["admin_level"="2"]->.country;
rel["boundary"="administrative"]["name"=${JSON.stringify(search.city)}]["admin_level"~"^(5|6|7|8|9|10)$"]->.named;
rel.named(area.country)->.cities;
.cities out ids 2;
if (cities.count(relations) == 1) {
  .cities map_to_area -> .city;
  nwr(area.city)["${key}"="${value}"]["name"]${search.target === "no_website" ? '[!"website"][!"contact:website"][!"url"]' : ""};
  out tags ${search.limit};
}`;
}

const osmElement = z.object({
  type: z.enum(["node", "way", "relation"]),
  id: z.number().int().positive(),
  tags: z.record(z.string(), z.string()).optional(),
});
const payloadSchema = z.object({ remark: z.string().optional(), elements: z.array(osmElement).max(102) });

async function readResponse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("OpenStreetMap returned an empty response. Try again later.");
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1_048_576) throw new Error("OpenStreetMap returned too much data. Choose a smaller limit.");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function queryOverpass(search: Search, request: typeof fetch) {
  const failures: string[] = [];
  for (const endpoint of overpassEndpoints) {
    const host = new URL(endpoint).hostname;
    let response: Response;
    try {
      response = await request(endpoint, {
        method: "POST",
        headers: { Accept: "application/json", "User-Agent": "LeadHunterAI/1.0 (interactive business discovery)" },
        body: new URLSearchParams({ data: overpassQuery(search) }),
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(35_000),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      failures.push(host + ": " + (name === "TimeoutError" || name === "AbortError" ? "timed out" : (error instanceof Error ? error.message : "network error").slice(0, 80)));
      continue;
    }
    if (response.ok) return response;
    void response.body?.cancel().catch(() => {});
    failures.push(host + ": HTTP " + response.status + (response.status === 429 ? " (rate-limited)" : response.status === 504 ? " (busy)" : ""));
    if (response.status === 400) break;
  }
  console.error(JSON.stringify({ event: "overpass_failed", failures }));
  if (failures.every((failure) => /429|504|busy|rate/.test(failure))) {
    throw new Error("OpenStreetMap is busy or rate-limited. Try again later. (" + failures.join("; ") + ")");
  }
  throw new Error("OpenStreetMap could not complete the request. Try again later. (" + failures.join("; ") + ")");
}

export async function discoverOsm(search: Search, request: typeof fetch = fetch) {
  const response = await queryOverpass(search, request);
  const text = await readResponse(response);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("OpenStreetMap returned an unreadable response. Try again later.");
  }
  const payload = payloadSchema.safeParse(json);
  if (!payload.success || payload.data.remark) {
    throw new Error("OpenStreetMap returned an incomplete response. Try again later.");
  }
  const boundaries = payload.data.elements.filter(({ tags }) => !tags);
  if (boundaries.length !== 1) {
    throw new Error(boundaries.length > 1 ? "Multiple city boundaries match. Try the exact local city name or use CSV import." :
      "No city boundary matches that name and country. Enter a city or town (not a state or province), spelled as on openstreetmap.org.");
  }
  const rows = payload.data.elements.filter(({ tags }) => tags?.name).slice(0, search.limit).map(({ type, id, tags = {} }) => {
    const [house, street] = [tags["addr:housenumber"], tags["addr:street"]];
    return {
      name: tags.name, country: search.country, city: search.city,
      category: search.category.replaceAll("_", " "),
      address: house && street ? house + " " + street : "",
      phone: tags["contact:phone"] || tags.phone || "",
      email: tags["contact:email"] || tags.email || "",
      website: tags["contact:website"] || tags.website || tags["contact:facebook"] || tags["contact:instagram"] || "",
      source_url: `https://www.openstreetmap.org/${type}/${id}`,
      source_id: `${type}/${id}`,
    };
  });
  return normalizeBusinessRecords(rows, { limit: search.limit }, false);
}
