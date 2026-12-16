import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import { z } from "zod";
import type { Place } from "./stored";

// Saved leads keep the overnight check result and every contact the sources listed, so the website
// is not checked twice and phone numbers, emails and social profiles are ready on the lead page.
// Used by "Save selected as leads" and by Autopilot.
const prospectToVerdict: Record<string, string> = {
  has_website: "owned", likely_prospect: "no_website_found", social_only: "third_party_only", broken_website: "unreachable", needs_review: "ambiguous",
  website_upgrade: "upgrade",
};
export type SavedLead = { id: string; identity: string; website_verdict: string; review_status: string };
export type LeadChange = { id: string; verdict: string | null; url: string | null; checked_at: string | null; closed: boolean;
  research_at: string | null; research_status: string | null };
export type ContactRow = { business_id: string; kind: string; value: string; source: string; source_url: string | null };
export type CheckRow = { business_id: string; kind: string; method: string; url: string | null; verdict: string; reasoning: string;
  signals: Record<string, unknown> };

export function evidenceFor(places: Place[], leads: SavedLead[]) {
  const byIdentity = new Map(leads.map((lead) => [lead.identity, lead]));
  const contacts: ContactRow[] = [];
  const checks: CheckRow[] = [];
  const changes: LeadChange[] = [];
  for (const place of places) {
    const lead = byIdentity.get(place.identity);
    if (!lead) continue;
    const verdict = prospectToVerdict[place.prospect_status];
    const closed = place.prospect_status === "closed" && lead.review_status === "new";
    // The deep-research result comes along too: researched with no website found means qualified, ready to draft.
    if ((verdict && lead.website_verdict === "unchecked") || closed || place.research_at) {
      changes.push({ id: lead.id, verdict: verdict && lead.website_verdict === "unchecked" ? verdict : null, url: place.web_url,
        checked_at: place.web_checked_at, closed, research_at: place.research_at, research_status: place.research_status });
    }
    if (verdict && lead.website_verdict === "unchecked") {
      checks.push({ business_id: lead.id, kind: "website", method: "bulk_check", url: place.web_url, verdict: verdict.slice(0, 40),
        reasoning: [`Overnight check ${place.web_checked_at?.slice(0, 10) ?? ""}: ${place.web_reason ?? "no website found"}`,
          place.overture_checked_at ? (place.overture_name ? `Overture Maps lists "${place.overture_name}"` +
            (place.overture_websites?.length ? ` with website ${place.overture_websites[0]}` : " without a website of its own") +
            (place.overture_socials?.length ? ` and ${place.overture_socials.length} social profile(s).` : ".") : "No matching Overture Maps record.") : ""]
          .concat(place.web_improvements?.length ? ["Basic free-builder website. Improvements: " + place.web_improvements.join(" ")] : [])
          .filter(Boolean).join(" ").slice(0, 2000), signals: place.web_improvements?.length ? { improvements: place.web_improvements } : {} });
    }
    const add = (kind: string, value: string | null | undefined, source: string) => {
      if (!value) return;
      let normalized = value.trim();
      if (kind === "phone") {
        const parsed = parsePhoneNumberFromString(normalized, (place.country || "US") as CountryCode);
        if (!parsed?.isValid()) return;
        normalized = parsed.number;
      } else if (kind === "email") {
        normalized = normalized.toLowerCase();
        if (!z.email().safeParse(normalized).success) return;
      } else if (!/^https?:\/\//i.test(normalized)) return;
      if (!contacts.some((contact) => contact.business_id === lead.id && contact.kind === kind && contact.value === normalized)) {
        contacts.push({ business_id: lead.id, kind, value: normalized.slice(0, 2048), source, source_url: kind === "social" ? normalized : place.source_url });
      }
    };
    add("phone", place.phone, "listing");
    add("email", place.email, "listing");
    if (place.website_status === "third_party_only") add("social", place.website, "listing");
    (place.overture_phones ?? []).forEach((phone) => add("phone", phone, "overture"));
    (place.overture_emails ?? []).forEach((email) => add("email", email, "overture"));
    (place.overture_socials ?? []).forEach((social) => add("social", social, "overture"));
  }
  return { changes, contacts, checks };
}
