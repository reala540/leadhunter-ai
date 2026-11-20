import type { SearchResult, SecondOpinion } from "./search";
import { findPhoneNumbersInText, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import { z } from "zod";
import hostedSiteDomains from "../data/hosted_site_domains.json";
import thirdPartyList from "../data/third_party_hosts.json";
import type { FetchedPage, PageFetcher } from "./net";

export const verdictLabels = {
  unchecked: "Not yet verified",
  no_website_found: "No website found in our checks",
  third_party_only: "Only a third-party profile",
  unreachable: "Listed website is unreachable",
  parked: "Domain is parked or for sale",
  upgrade: "Basic free website (upgrade lead)",
  owned: "Verified business website",
  unrelated: "Listed website belongs to someone else",
  ambiguous: "Possible website — needs manual review",
} as const;
export type Verdict = keyof typeof verdictLabels;

// Verdicts that indicate the business probably needs a (new) website.
export const prospectVerdicts: Verdict[] = ["no_website_found", "third_party_only", "unreachable", "parked"];

export interface LeadFacts {
  name: string; country: string; city: string; address: string;
  website: string | null; websiteCandidates?: string[]; website_status: string; email: string | null; phone: string | null;
  category?: string;
}

export interface PageEvidence {
  finalUrl: string; title: string; siteName: string; text: string;
  emails: string[]; phones: string[]; contactLinks: string[]; parked: boolean; noMarketing: boolean;
  features?: SiteFeatures;
}

// What a page offers, read from its whole HTML (including data JavaScript-built pages use), so a feature is only
// reported missing when it appears nowhere. Mirrors scripts/webcheck.py.
export interface SiteFeatures { mobileLayout: boolean; tapToCall: boolean; onlineBooking: boolean; servicesListed: boolean; hoursShown: boolean; readable: boolean }
export function siteFeatures(html: string): SiteFeatures {
  const lower = html.toLowerCase();
  return {
    mobileLayout: /<meta[^>]+name=["']viewport["']/i.test(html),
    tapToCall: lower.includes("tel:"),
    onlineBooking: /\b(book(ing)?|appointment|schedule|reserv(e|ation)|squareup\.com\/appointments|calendly|vagaro|booksy|opentable|resy|fresha|styleseat|setmore|acuity)\b/.test(lower),
    servicesListed: /\b(services?|menu|prices?|pricing|treatments?|packages?)\b|\$\s?\d/.test(lower),
    hoursShown: /\b(hours|open(ing)? times|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?)\b/.test(lower),
    readable: html.length > 2_000,
  };
}
const bookingCategories = new Set(["hairdresser", "barber", "beauty_salon", "dentist", "car_repair", "gym", "veterinary", "car_wash", "photographer", "tailor", "restaurant"]);
export function siteImprovements(features: SiteFeatures | undefined, category = ""): string[] {
  if (!features?.readable) return [];
  const category_ = category.toLowerCase().replaceAll(" ", "_");
  return [
    !features.mobileLayout && "The site isn't set up for phones (no mobile layout).",
    !features.tapToCall && "There's no tap-to-call button for visitors on a phone.",
    bookingCategories.has(category_) && !features.onlineBooking && "Customers can't book an appointment online.",
    !features.servicesListed && "Services and prices aren't listed.",
    !features.hoursShown && "Opening hours aren't shown.",
  ].filter((item): item is string => Boolean(item));
}

// Social, directory, review, booking and delivery platforms: a listing there is not the business's own website.
const thirdPartyHosts: string[] = thirdPartyList;
export function isHostedSite(host: string) {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  return Object.keys(hostedSiteDomains).some((domain) => normalized.endsWith("." + domain));
}

export function isThirdPartyHost(host: string) {
  const normalized = host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  return !isHostedSite(normalized) && thirdPartyHosts.some((domain) => normalized === domain || normalized.endsWith("." + domain));
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ndash: "–", mdash: "—" };
function decode(text: string) {
  return text.replace(/&(#x?[\da-f]+|\w+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : match;
    }
    return entities[code.toLowerCase()] ?? match;
  });
}
const squash = (value: string) => decode(value).replace(/\s+/g, " ").trim();
const emailSchema = z.email();
const parkedPattern = /(domain (name )?(is|may be) for sale|buy this domain|this domain is parked|parked (free|domain)|domain parking|hugedomains|sedoparking|sedo\.com|afternic|dan\.com\/buy|is available for purchase|related searches|this web page is parked)/i;
const noMarketingPattern = /(no|not accept(ing)?|do not send( us)?|don'?t send)\s+(unsolicited|marketing|sales|solicitations?|cold)\b|no solicitations?\b|no sales calls/i;

export function extractPage(page: FetchedPage, country: string): PageEvidence {
  const html = page.body.slice(0, 600_000);
  const title = squash(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").slice(0, 300);
  const siteName = squash(/<meta[^>]+property=["']og:site_name["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ??
    /<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:site_name["']/i.exec(html)?.[1] ?? "").slice(0, 300);
  const rendered = squash(html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).slice(0, 60_000);
  const hostname = new URL(page.finalUrl).hostname;
  // Square Online stores public page copy in rich-text operations before it renders in the browser.
  const squareCopy = hostname.endsWith(".square.site") &&
    /<meta[^>]*name=["']generator["'][^>]*content=["']Square Online["']/i.test(html) &&
    html.includes('"subdomain":' + JSON.stringify(hostname))
    ? [...html.matchAll(/"insert"\s*:\s*("(?:[^"\\]|\\.)*")/g)].slice(0, 200).map((match) => {
      try { return JSON.parse(match[1]) as string; } catch { return ""; }
    }).join(" ")
    : "";
  const text = squash(rendered + " " + squareCopy).slice(0, 60_000);
  const hrefs = [...html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["']/gi)].map((match) => decode(match[1]).trim());

  const emails = new Set<string>();
  for (const href of hrefs) {
    if (/^mailto:/i.test(href)) emails.add(decodeURIComponent(href.slice(7).split("?")[0]).trim().toLowerCase());
  }
  for (const match of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}\b/gi)) emails.add(match[0].toLowerCase());
  const validEmails = [...emails].filter((email) => emailSchema.safeParse(email).success &&
    !/\.(png|jpe?g|gif|webp|svg)$/.test(email) && !/(sentry|wixpress|example\.(com|org)|domain\.com|email\.com)/.test(email)).slice(0, 10);

  const phones = new Set<string>();
  const region = (["US", "GB", "CA", "AU"].includes(country) ? country : "US") as CountryCode;
  for (const href of hrefs) {
    if (/^tel:/i.test(href)) {
      const parsed = parsePhoneNumberFromString(decodeURIComponent(href.slice(4)), region);
      if (parsed?.isValid()) phones.add(parsed.number);
    }
  }
  for (const found of findPhoneNumbersInText(text.slice(0, 30_000), region)) {
    if (found.number.isValid()) phones.add(found.number.number);
    if (phones.size >= 10) break;
  }

  const base = new URL(page.finalUrl);
  const contactLinks = [...new Set(hrefs.filter((href) => /contact|about|find-us|location|visit/i.test(href))
    .map((href) => { try { return new URL(href, base); } catch { return null; } })
    .filter((url): url is URL => Boolean(url && url.hostname === base.hostname && /^https?:$/.test(url.protocol)))
    .map((url) => { url.hash = ""; return url.href; }))].slice(0, 3);

  return {
    finalUrl: page.finalUrl, title, siteName, text, emails: validEmails, phones: [...phones].slice(0, 10), contactLinks,
    parked: parkedPattern.test(title + " " + text.slice(0, 5000)) || (text.length < 400 && /for sale|coming soon|under construction/i.test(text)),
    noMarketing: noMarketingPattern.test(text),
    features: siteFeatures(html),
  };
}

const stopwords = new Set(["the", "and", "of", "ltd", "limited", "llc", "inc", "co", "company", "corp", "plc", "llp", "pty", "a", "an", "at", "on", "in", "by", "&"]);
export function nameTokens(name: string) {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/['’]/g, "").split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !stopwords.has(token));
}
const normalizeText = (value: string) => value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/['’]/g, "");

export interface Assessment { verdict: "owned" | "ambiguous" | "unrelated" | "parked"; score: number; reasons: string[]; signals: Record<string, boolean> }

export function assessOwnership(lead: LeadFacts, page: PageEvidence): Assessment {
  if (page.parked) return { verdict: "parked", score: 0, reasons: ["The page looks like a parked or for-sale domain."], signals: { parked: true } };
  const host = new URL(page.finalUrl).hostname.replace(/^www\./, "");
  const tokens = nameTokens(lead.name);
  const heading = normalizeText(page.title + " " + page.siteName);
  const body = normalizeText(page.text.slice(0, 20_000));
  const share = (haystack: string) => tokens.length ? tokens.filter((token) => new RegExp("\\b" + token + "\\b").test(haystack)).length / tokens.length : 0;
  const slug = tokens.join("");
  const hosted = isHostedSite(host);
  const signals = {
    phone: Boolean(lead.phone && page.phones.includes(lead.phone)),
    email: Boolean(lead.email && (page.emails.includes(lead.email) || lead.email.split("@")[1] === host)),
    address: false,
    nameInTitle: share(heading) >= 0.67,
    nameInText: share(body) >= 0.67,
    domainMatchesName: slug.length >= 4 && (host.replace(/[^a-z0-9]/g, "").includes(slug) ||
      (tokens.length > 1 && tokens.filter((token) => token.length > 2).every((token) => host.includes(token)))),
    city: Boolean(lead.city && new RegExp("\\b" + normalizeText(lead.city).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(body)),
  };
  const addressMatch = /^(\d+[a-z]?)\s+(.+)$/i.exec(lead.address.trim());
  if (addressMatch) {
    const street = nameTokens(addressMatch[2]).find((token) => !["street", "st", "road", "rd", "avenue", "ave", "lane", "ln", "drive", "dr"].includes(token));
    if (street) signals.address = new RegExp("\\b" + addressMatch[1].toLowerCase() + "\\b[^.]{0,40}\\b" + street).test(body);
  }
  const reasons: string[] = [];
  let score = 0;
  if (signals.phone) { score += 3; reasons.push("The listed telephone number appears on the site."); }
  if (signals.address) { score += 3; reasons.push("The listed street address appears on the site."); }
  if (signals.email) { score += 2; reasons.push("The listed email appears on the site or uses the site's domain."); }
  if (signals.nameInTitle) { score += 2; reasons.push("The business name appears in the page title."); }
  else if (signals.nameInText) { score += 1; reasons.push("The business name appears in the page text."); }
  if (signals.domainMatchesName) { score += 1; reasons.push("The domain contains the business name."); }
  if (signals.city) { score += 1; reasons.push("The page mentions " + lead.city + "."); }
  // A matching phone or address alone can come from a shopping-centre or directory page listing
  // neighbouring businesses, so ownership also needs the business's name in the title, text or domain.
  const named = signals.nameInTitle || signals.nameInText || signals.domainMatchesName;
  const hard = (signals.phone || signals.address || signals.email) && named;
  const verdict = hard && score >= 4 ? "owned" :
    !hosted && signals.nameInTitle && signals.city && signals.domainMatchesName ? "owned" :
    score >= 2 ? "ambiguous" : "unrelated";
  if (!reasons.length) reasons.push("No matching name, telephone, address or email was found.");
  if (verdict === "ambiguous") reasons.push("The evidence is not strong enough to confirm ownership; review manually.");
  return { verdict, score, reasons, signals };
}

// Unlike nameTokens, keep single letters: "Big C Vanity" lives at bigcvanity.com.
const slugTokens = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['’]/g, "")
  .split(/[^a-z0-9]+/).filter((token) => token && !stopwords.has(token));

export function domainCandidates(name: string, country: string) {
  const all = slugTokens(name);
  const tokens = all.filter((token) => !["cafe", "restaurant", "shop"].includes(token) || all.length === 1);
  const slugs = [...new Set([all.join(""), tokens.join(""), all.join("-")])].filter((slug) => slug.length >= 4 && slug.length <= 50);
  const tlds = { US: ["com", "net", "us"], GB: ["co.uk", "com", "uk"], CA: ["ca", "com"], AU: ["com.au", "au", "com"] }[country] ?? ["com"];
  const domains = slugs.flatMap((slug) => tlds.map((tld) => slug + "." + tld)).slice(0, 6);
  const primary = all.join("");
  if (primary.length < 4 || primary.length > 50) return domains;
  const hosted = Object.entries(hostedSiteDomains).filter(([, guess]) => guess).map(([domain]) => primary + "." + domain);
  return [domains[0], ...hosted, ...domains.slice(1)].filter(Boolean);
}

export interface CheckRecord { kind: "website" | "contact"; method: "source_link" | "domain_guess" | "web_search" | "site_page"; url: string | null; verdict: string; reasoning: string; signals: Record<string, unknown> }
export interface ContactRecord { kind: "email" | "phone"; value: string; source: "listing" | "website"; source_url: string | null; status: "source_listed" | "corroborated" | "conflict"; no_marketing_notice: boolean }
export interface VerificationResult { verdict: Verdict; website: string | null; checks: CheckRecord[]; contacts: ContactRecord[] }

export interface VerifyDeps {
  fetchPage: PageFetcher;
  resolves: (host: string) => Promise<boolean>;
  search?: (lead: LeadFacts) => Promise<SearchResult>;
  secondOpinion?: (lead: LeadFacts, url: string, evidence: string) => Promise<SecondOpinion>;
  deadline?: number;
}

export async function verifyBusiness(lead: LeadFacts, deps: VerifyDeps): Promise<VerificationResult> {
  const deadline = deps.deadline ?? Date.now() + 40_000;
  const checks: CheckRecord[] = [];
  const tried = new Set<string>();
  let owned: { page: PageEvidence; url: string } | null = null;
  let ambiguous: string | null = null;
  let sourceOutcome: Verdict | null = null;

  const inspect = async (url: string, method: CheckRecord["method"]) => {
    const candidate = new URL(url);
    const host = candidate.hostname.replace(/^www\./, "");
    const key = isHostedSite(host) ? host + candidate.pathname : host;
    if (tried.has(key) || Date.now() > deadline) return null;
    tried.add(key);
    try {
      const fetched = await deps.fetchPage(url);
      if (fetched.status >= 400) {
        checks.push({ kind: "website", method, url, verdict: "unreachable", reasoning: `The site returned HTTP ${fetched.status}.`, signals: { status: fetched.status } });
        return "unreachable" as const;
      }
      if (isThirdPartyHost(new URL(fetched.finalUrl).hostname)) {
        checks.push({ kind: "website", method, url: fetched.finalUrl, verdict: "third_party_only",
          reasoning: "The address redirects to a third-party profile or directory.", signals: {} });
        return "third_party_only" as const;
      }
      const page = extractPage(fetched, lead.country);
      const assessment = assessOwnership(lead, page);
      checks.push({ kind: "website", method, url: fetched.finalUrl, verdict: assessment.verdict, reasoning: assessment.reasons.join(" "),
        signals: { ...assessment.signals, score: assessment.score, title: page.title.slice(0, 160) } });
      if (assessment.verdict === "owned" && !owned) owned = { page, url: fetched.finalUrl };
      if (assessment.verdict === "ambiguous" && !ambiguous) ambiguous = fetched.finalUrl;
      return assessment.verdict;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Request failed";
      checks.push({ kind: "website", method, url, verdict: "unreachable", reasoning: "The site could not be loaded: " + reason.slice(0, 200), signals: {} });
      return "unreachable" as const;
    }
  };

  // 1. The link supplied by the source.
  if (lead.website) {
    const host = new URL(lead.website).hostname;
    if (isThirdPartyHost(host)) {
      sourceOutcome = "third_party_only";
      checks.push({ kind: "website", method: "source_link", url: lead.website, verdict: "third_party_only",
        reasoning: "The source lists only a third-party profile (" + host + "). Third-party platforms are not fetched.", signals: {} });
    } else {
      const outcome = await inspect(lead.website, "source_link");
      sourceOutcome = outcome === "owned" ? "owned" : outcome === "parked" ? "parked" : outcome === "unrelated" ? "unrelated" :
        outcome === "ambiguous" ? "ambiguous" : outcome === "third_party_only" ? "third_party_only" : "unreachable";
    }
  }

  // 2. Previously discovered candidates. Recheck the actual page before accepting ownership.
  if (!owned) {
    for (const candidate of [...new Set(lead.websiteCandidates ?? [])].slice(0, 5)) {
      if (owned || Date.now() >= deadline) break;
      let url: URL;
      try { url = new URL(candidate); } catch { continue; }
      if (!/^https?:$/.test(url.protocol) || isThirdPartyHost(url.hostname)) continue;
      await inspect(url.href, "source_link");
    }
  }

  // 3. Likely domains derived from the business name.
  if (!owned) {
    for (const domain of domainCandidates(lead.name, lead.country)) {
      if (Date.now() > deadline || owned) break;
      if (!(await deps.resolves(domain))) continue;
      await inspect("https://" + domain + "/", "domain_guess");
    }
  }

  // 4. Web search (Google through Gemini, or Brave), skipping directories and social platforms. Every site found
  //    is visited and must pass the same ownership test. When Gemini names a website the page check cannot
  //    confirm, OpenRouter gives a second opinion and the lead is held for review rather than called a prospect.
  if (!owned && deps.search && Date.now() < deadline) {
    try {
      const result = await deps.search(lead);
      let fetched = 0;
      let claimedOutcome: string | null = null;
      for (const url of result.urls) {
        if (owned || fetched >= 3 || Date.now() > deadline) break;
        let host: string;
        try { host = new URL(url).hostname; } catch { continue; }
        if (isThirdPartyHost(host)) continue;
        fetched++;
        const outcome = await inspect(url, "web_search");
        if (url === result.claimed) claimedOutcome = outcome ?? "already_checked";
      }
      const claimedHost = result.claimed ? (() => { try { return new URL(result.claimed!).hostname; } catch { return ""; } })() : "";
      if (!owned && result.claimed && claimedHost && !isThirdPartyHost(claimedHost)) {
        let opinion: SecondOpinion | "none" = "none";
        if (deps.secondOpinion) {
          try {
            opinion = await deps.secondOpinion(lead, result.claimed, `${result.provider} says: ${result.summary}. Our page check: ${claimedOutcome ?? "not loaded"}.`);
          } catch {
            opinion = "unsure";
          }
        }
        const held = opinion !== "not_own" && claimedOutcome !== "unrelated";
        if (held && !ambiguous) ambiguous = result.claimed;
        checks.push({ kind: "website", method: "web_search", url: result.claimed, verdict: held ? "search_claims_site" : "search_claim_rejected",
          reasoning: `${result.provider} found ${result.claimed} as the business's website (${result.summary.trim() || "no reason given"}). ` +
            `The page check result was "${claimedOutcome ?? "not loaded"}". ` +
            (opinion === "none" ? "No second opinion is configured." : `OpenRouter's second opinion: ${opinion.replace("_", " ")}.`) +
            (held ? " Held for review instead of being treated as a prospect." : " Not treated as the business's website."),
          signals: { claimed: true, opinion, provider: result.provider } });
      }
      if (!fetched && !result.claimed) checks.push({ kind: "website", method: "web_search", url: null, verdict: "no_result",
        reasoning: `${result.provider} found no website of the business's own` + (result.summary ? `: ${result.summary}` : ".") +
          (result.urls.length ? " Only directories or social profiles appeared." : ""), signals: { results: result.urls.length, provider: result.provider } });
    } catch (error) {
      checks.push({ kind: "website", method: "web_search", url: null, verdict: "error",
        reasoning: "Web search failed: " + (error instanceof Error ? error.message : "unknown error").slice(0, 200), signals: {} });
    }
  }

  // 5. Contact pages on the verified site.
  const found = owned as { page: PageEvidence; url: string } | null;
  const sitePages: PageEvidence[] = found ? [found.page] : [];
  if (found) {
    for (const link of found.page.contactLinks.slice(0, 2)) {
      if (Date.now() > deadline) break;
      try {
        const fetched = await deps.fetchPage(link);
        if (fetched.status < 400) {
          const page = extractPage(fetched, lead.country);
          sitePages.push(page);
          checks.push({ kind: "contact", method: "site_page", url: fetched.finalUrl, verdict: "read",
            reasoning: `Found ${page.emails.length} email and ${page.phones.length} telephone entries.`, signals: {} });
        }
      } catch {
        // Contact pages are optional evidence.
      }
    }
  }

  const contacts: ContactRecord[] = [];
  const siteEmails = new Map<string, string>();
  const sitePhones = new Map<string, string>();
  const noMarketing = sitePages.some((page) => page.noMarketing);
  for (const page of sitePages) {
    page.emails.forEach((email) => siteEmails.set(email, page.finalUrl));
    page.phones.forEach((phone) => sitePhones.set(phone, page.finalUrl));
  }
  if (lead.email) contacts.push({ kind: "email", value: lead.email, source: "listing", source_url: null,
    status: siteEmails.has(lead.email) ? "corroborated" : siteEmails.size ? "conflict" : "source_listed", no_marketing_notice: noMarketing });
  if (lead.phone) contacts.push({ kind: "phone", value: lead.phone, source: "listing", source_url: null,
    status: sitePhones.has(lead.phone) ? "corroborated" : sitePhones.size ? "conflict" : "source_listed", no_marketing_notice: noMarketing });
  for (const [email, url] of siteEmails) if (email !== lead.email) contacts.push({ kind: "email", value: email, source: "website", source_url: url, status: "corroborated", no_marketing_notice: noMarketing });
  for (const [phone, url] of sitePhones) if (phone !== lead.phone) contacts.push({ kind: "phone", value: phone, source: "website", source_url: url, status: "corroborated", no_marketing_notice: noMarketing });

  const ownedUrl = found?.url ?? null;
  // A confirmed site on a free website builder with specific, checkable gaps is a website-upgrade lead.
  const improvements = found && isHostedSite(new URL(found.url).hostname) ? siteImprovements(found.page.features, lead.category) : [];
  if (improvements.length) {
    checks.push({ kind: "website", method: "site_page", url: found!.url, verdict: "upgrade",
      reasoning: "Basic free-builder website. Improvements: " + improvements.join(" "), signals: { improvements } });
  }
  const verdict: Verdict = improvements.length ? "upgrade" : ownedUrl ? "owned" : ambiguous ? "ambiguous" :
    sourceOutcome === "unrelated" ? "unrelated" : sourceOutcome === "unreachable" ? "unreachable" :
    sourceOutcome === "parked" ? "parked" : sourceOutcome === "third_party_only" ? "third_party_only" : "no_website_found";
  return { verdict, website: ownedUrl ?? ambiguous, checks, contacts: contacts.slice(0, 20) };
}
