import type { requireAdmin } from "./auth";
import { websiteEvidenceLabels } from "./locations";
import { prospectVerdicts, verdictLabels } from "./verify";

// Shared by the Leads page and its CSV export so both always apply exactly the same filters.
const reviewStatuses = ["new", "reviewing", "qualified", "poor_fit", "do_not_contact"];
const stages = ["prospect", "contacted", "replied", "interested", "proposal", "won", "lost"];
const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 100) : "";
const like = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseLeadFilters(params: Record<string, unknown>) {
  const verdict = text(params.verdict);
  const batch = (typeof params.batch === "string" ? params.batch : "").split(",").filter((id) => uuidPattern.test(id)).slice(0, 5).join(",");
  const saved = params.saved === "today" || params.saved === "week" ? params.saved : "";
  // Leads picked on the deep research page (their ids).
  const pick = (typeof params.pick === "string" ? params.pick : "").split(",").filter((id) => uuidPattern.test(id)).slice(0, 300).join(",");
  return {
    // Leads from one save on Find businesses (its import ids), or saved today / this week.
    batch,
    pick,
    saved,
    q: text(params.q),
    country: ["US", "GB", "CA", "AU"].includes(text(params.country)) ? text(params.country) : "",
    region: text(params.region),
    city: text(params.city),
    email: params.email === "1" ? "1" : "",
    source: Object.hasOwn(websiteEvidenceLabels, text(params.source)) ? text(params.source) : "",
    verdict: verdict === "prospects" || Object.hasOwn(verdictLabels, verdict) ? verdict : "",
    review: reviewStatuses.includes(text(params.review)) ? text(params.review) : "",
    stage: stages.includes(text(params.stage)) ? text(params.stage) : "",
    // "done": leads already emailed or contacted, or marked not a fit / do not contact. They are listed apart from the
    // leads still to work on, so they are never ticked again by mistake.
    done: params.done === "1" ? "1" : "",
    // A step of the research flow (the "What's left" box): research | possible | draft | call.
    step: ["research", "possible", "draft", "call"].includes(text(params.step)) ? text(params.step) : "",
    // Default: leads you can email first, then phone, then social profile; strongest prospects first within each.
    sort: params.sort === "name" ? "name" : params.sort === "discovered_at" || (!params.sort && (batch || saved || pick)) ? "discovered_at" : "contact",
  };
}
export type LeadFilters = ReturnType<typeof parseLeadFilters>;

interface Filterable {
  eq(column: string, value: string | boolean): Filterable; ilike(column: string, value: string): Filterable;
  in(column: string, values: string[]): Filterable; not(column: string, operator: string, value: null | string): Filterable;
  gte(column: string, value: string): Filterable; or(filters: string): Filterable; is(column: string, value: null | boolean): Filterable;
  neq(column: string, value: string): Filterable;
}
const doneCondition = "stage.neq.prospect,review_status.in.(poor_fit,do_not_contact)";

// The research flow: research first (required), then a possible website to check, then drafting, or calling /
// messaging leads without an email.
export function applyStep<T>(query: T, step: string): T {
  const result = query as unknown as Filterable;
  if (step === "research") return result.is("research_at", null) as unknown as T;
  if (step === "possible") return result.not("research_at", "is", null).eq("website_verdict", "ambiguous") as unknown as T;
  if (step === "draft") return result.not("research_at", "is", null).eq("review_status", "qualified").eq("has_email", true)
    .eq("has_message", false).neq("website_verdict", "owned") as unknown as T;
  if (step === "call") return result.not("research_at", "is", null).eq("has_email", false).or("has_phone.eq.true,has_social.eq.true") as unknown as T;
  return query;
}
export const isDone = (lead: { stage: string; review_status: string }) =>
  lead.stage !== "prospect" || ["poor_fit", "do_not_contact"].includes(lead.review_status);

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
  // Unless you filter by review or stage yourself, the to-do views hide finished leads and the Done view shows only them.
  if (filters.done) result = result.or(doneCondition);
  else if (!filters.review && !filters.stage) result = result.eq("stage", "prospect").not("review_status", "in", "(poor_fit,do_not_contact)");
  result = applyStep(result, filters.step);
  if (filters.saved) {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    if (filters.saved === "week") since.setUTCDate(since.getUTCDate() - 6);
    result = result.gte("discovered_at", since.toISOString());
  }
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

// Businesses saved by the given save(s) on Find businesses, plus leads picked on the deep research page.
export async function batchIds(db: Awaited<ReturnType<typeof requireAdmin>>, batch: string, pick = "") {
  if (!batch && !pick) return null;
  const ids = new Set(pick ? pick.split(",") : []);
  if (batch) {
    const { data } = await db.from("business_sources").select("business_id").in("job_id", batch.split(","));
    for (const row of data ?? []) ids.add(row.business_id);
  }
  return ids.size ? [...ids] : ["00000000-0000-0000-0000-000000000000"];
}
