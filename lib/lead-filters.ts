import { websiteEvidenceLabels } from "./locations";
import { prospectVerdicts, verdictLabels } from "./verify";

// Shared by the Leads page and its CSV export so both always apply exactly the same filters.
const reviewStatuses = ["new", "reviewing", "qualified", "poor_fit", "do_not_contact"];
const stages = ["prospect", "contacted", "replied", "interested", "proposal", "won", "lost"];
const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 100) : "";
const like = (value: string) => value.replace(/[\\%_]/g, "\\$&");

export function parseLeadFilters(params: Record<string, unknown>) {
  const verdict = text(params.verdict);
  return {
    q: text(params.q),
    country: ["US", "GB", "CA", "AU"].includes(text(params.country)) ? text(params.country) : "",
    region: text(params.region),
    city: text(params.city),
    email: params.email === "1" ? "1" : "",
    source: Object.hasOwn(websiteEvidenceLabels, text(params.source)) ? text(params.source) : "",
    verdict: verdict === "prospects" || Object.hasOwn(verdictLabels, verdict) ? verdict : "",
    review: reviewStatuses.includes(text(params.review)) ? text(params.review) : "",
    stage: stages.includes(text(params.stage)) ? text(params.stage) : "",
    // Default: leads you can email first, then phone, then social profile; strongest prospects first within each.
    sort: params.sort === "name" ? "name" : params.sort === "discovered_at" ? "discovered_at" : "contact",
  };
}
export type LeadFilters = ReturnType<typeof parseLeadFilters>;

interface Filterable {
  eq(column: string, value: string | boolean): Filterable; ilike(column: string, value: string): Filterable;
  in(column: string, values: string[]): Filterable; not(column: string, operator: string, value: null): Filterable;
}
export function applyLeadFilters<T>(query: T, filters: LeadFilters): T {
  let result = query as unknown as Filterable;
  if (filters.q) result = result.ilike("name", "%" + like(filters.q) + "%");
  if (filters.country) result = result.eq("country", filters.country);
  if (filters.region) result = result.ilike("region", like(filters.region));
  if (filters.city) result = result.ilike("city", "%" + like(filters.city) + "%");
  if (filters.source) result = result.eq("website_status", filters.source);
  if (filters.email) result = result.eq("has_email", true);
  if (filters.verdict === "prospects") result = result.in("website_verdict", prospectVerdicts);
  else if (filters.verdict) result = result.eq("website_verdict", filters.verdict);
  if (filters.review) result = result.eq("review_status", filters.review);
  if (filters.stage) result = result.eq("stage", filters.stage);
  return result as unknown as T;
}

interface Orderable { order(column: string, options?: { ascending?: boolean }): Orderable }
export function orderLeads<T>(query: T, filters: LeadFilters): T {
  const ordered = query as unknown as Orderable;
  const result = filters.sort === "name" ? ordered.order("name").order("id")
    : filters.sort === "discovered_at" ? ordered.order("discovered_at", { ascending: false }).order("id")
    : ordered.order("contact_rank").order("prospect_rank").order("discovered_at", { ascending: false }).order("id");
  return result as unknown as T;
}
