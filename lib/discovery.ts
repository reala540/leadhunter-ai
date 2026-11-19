import { createHash } from "node:crypto";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import Papa from "papaparse";
import { z } from "zod";

const countries = { US: "US", "UNITED STATES": "US", GB: "GB", UK: "GB", "UNITED KINGDOM": "GB", CA: "CA", CANADA: "CA", AU: "AU", AUSTRALIA: "AU" } as const;
export const maxRows = 500;
export const maxBytes = 256 * 1024;
const clean = (value?: string) => value?.normalize("NFKC").trim().replace(/\s+/g, " ") ?? "";
const normalized = (value: string) => value.toLowerCase();
const emailSchema = z.email();

export function publicLink(value: string) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        !url.hostname.includes(".") || /^(?:\d+\.){3}\d+$/.test(url.hostname) ||
        /\.(localhost|local|internal)\.?$/i.test(url.hostname) || url.port) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function websiteEvidence(website: string | null) {
  if (!website) return "unknown";
  const host = new URL(website).hostname.toLowerCase().replace(/\.$/, "");
  const social = ["facebook.com", "instagram.com", "linkedin.com", "linktr.ee", "yelp.com", "tiktok.com"];
  return social.some((domain) => host === domain || host.endsWith("." + domain)) ? "third_party_only" : "website_candidate";
}

export const websiteLabels = {
  unknown: "Unknown",
  third_party_only: "Third-party profile",
  website_candidate: "Website candidate",
} as const;

export const csvProvider = {
  name: "CSV import",
  source: "Administrator-supplied public business records",
  license: "Declared by the importer for each import",
  usage: "Import records only from sources that permit reuse.",
  maxRows,
  fields: ["name", "country", "region", "city", "category", "address", "phone", "email", "website", "source_url", "source_id"],
};

export interface DiscoveryFilters {
  country?: string;
  region?: string;
  city?: string;
  category?: string;
  websiteStatus?: string;
  hasEmail?: boolean;
  hasPhone?: boolean;
  limit: number;
}

export interface BusinessDiscoveryProvider {
  discover: (input: string, filters: DiscoveryFilters) => ReturnType<typeof parseBusinessCsv>;
}

export function parseBusinessCsv(input: string, filters: DiscoveryFilters) {
  if (Buffer.byteLength(input, "utf8") > maxBytes) throw new Error("The CSV exceeds 256 KiB.");
  if (!Number.isInteger(filters.limit) || filters.limit < 1 || filters.limit > maxRows) throw new Error("Choose a limit from 1 to 500.");
  const csv = Papa.parse<Record<string, string>>(input, {
    header: true, skipEmptyLines: "greedy", transformHeader: (value) => value.trim().toLowerCase(),
  });
  const required = ["name", "country", "city", "category", "source_url"];
  if (csv.errors.length || Object.keys(csv.meta.renamedHeaders ?? {}).length ||
      !required.every((key) => csv.meta.fields?.includes(key))) {
    throw new Error("Use a valid CSV with unique headers: " + required.join(", ") + ".");
  }
  if (!csv.data.length || csv.data.length > maxRows) throw new Error("The CSV must contain 1 to 500 business records.");

  return normalizeBusinessRecords(csv.data, filters);
}

export function normalizeBusinessRecords(rows: Record<string, string>[], filters: DiscoveryFilters, strict = true) {
  const records = [];
  let invalid = 0;
  let excluded = 0;
  for (const row of rows) {
    const name = clean(row.name);
    const city = clean(row.city);
    const region = clean(row.region);
    const category = clean(row.category);
    const address = clean(row.address);
    const sourceUrl = publicLink(clean(row.source_url));
    const sourceId = clean(row.source_id);
    const countryKey = clean(row.country).toUpperCase();
    const country = Object.hasOwn(countries, countryKey) ? countries[countryKey as keyof typeof countries] : undefined;
    const websiteText = clean(row.website);
    const website = websiteText ? publicLink(/^[a-z][a-z\d+.-]*:/i.test(websiteText) ? websiteText : "https://" + websiteText) : null;
    const emailText = normalized(clean(row.email));
    const email = emailSchema.safeParse(emailText).success ? emailText : null;
    const phoneText = clean(row.phone);
    const parsedPhone = country && phoneText ? parsePhoneNumberFromString(phoneText, { defaultCountry: country, extract: false }) : null;
    const phone = parsedPhone?.isValid() ? parsedPhone.number : null;
    if (!country || !name || !city || !category || !sourceUrl ||
        (strict && ((websiteText && !website) || (emailText && !email) || (phoneText && !phone))) ||
        Object.values(row).some((value) => String(value).length > 2048)) {
      invalid++;
      continue;
    }

    const websiteStatus = websiteEvidence(website);
    const matches = (actual: string, filter?: string) => !filter || normalized(actual).includes(normalized(clean(filter)));
    if ((filters.country && country !== filters.country) || !matches(region, filters.region) ||
        !matches(city, filters.city) || !matches(category, filters.category) ||
        (filters.websiteStatus && websiteStatus !== filters.websiteStatus) ||
        (filters.hasEmail && !email) || (filters.hasPhone && !phone) || records.length >= filters.limit) {
      excluded++;
      continue;
    }

    const location = [name, country, region, city].map(normalized);
    const identity = sourceId && /^https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/\d+$/.test(sourceUrl)
      ? ["osm", sourceUrl] : sourceId && sourceUrl.startsWith("https://explore.overturemaps.org/") ? ["overture", sourceId] : address ? [...location, "address", normalized(address)] :
      phone ? [...location, "phone", phone] :
      [...location, "source", sourceUrl, sourceId, ...(sourceId ? [] : [category, email, website])];
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    records.push({
      identity: digest(identity), name, country, region, city, category, address,
      website, website_status: websiteStatus, email, phone,
      source_url: sourceUrl, source_id: sourceId,
      observation: digest([sourceUrl, sourceId, name, country, region, city, category, address, website, email, phone]),
    });
  }
  return { records, invalid, excluded, scanned: rows.length };
}

export const csvDiscoveryProvider: BusinessDiscoveryProvider = { discover: parseBusinessCsv };

export function evidenceScore(lead: {
  address: string; phone: string | null; email: string | null; website_status: keyof typeof websiteLabels;
}) {
  return Number(Boolean(lead.address)) + Number(Boolean(lead.phone)) + Number(Boolean(lead.email)) +
    Number(lead.website_status === "website_candidate");
}
