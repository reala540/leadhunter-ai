import type { LeadFacts } from "./verify";

// Web search used by website verification. Free options only:
// - Google Search through Gemini's "Grounding with Google Search" (GEMINI_API_KEY), with OpenRouter as a
//   second opinion when Gemini names a website the page check cannot confirm.
// - Brave Search API (BRAVE_SEARCH_API_KEY), if configured.
// Without either, verification relies on the source link and name-derived domain checks.

export interface SearchResult { urls: string[]; claimed: string | null; summary: string; provider: string }
export type SecondOpinion = "own" | "not_own" | "unsure";

// Automatic verification uses Brave only (if configured). Google Search grounding through Gemini is an
// on-demand check for saved leads, enabled with GOOGLE_GROUNDING_ENABLED=true. It relies on the Gemini
// project staying on the free tier (no billing account): requests beyond the free allowance then fail
// instead of being charged.
export function searchConfigured() {
  return Boolean(process.env.BRAVE_SEARCH_API_KEY);
}

export function groundingEnabled() {
  return Boolean(process.env.GEMINI_API_KEY) && (process.env.GOOGLE_GROUNDING_ENABLED ?? "").trim() === "true";
}

export async function webSearch(lead: LeadFacts, request: typeof fetch = fetch): Promise<SearchResult> {
  const urls = await braveSearch(`"${lead.name}" ${lead.city}`, lead.country, request);
  return { urls, claimed: null, summary: "", provider: "Brave Search" };
}

export async function braveSearch(query: string, country: string, request: typeof fetch = fetch): Promise<string[]> {
  const key = process.env.BRAVE_SEARCH_API_KEY;
  if (!key) return [];
  const params = new URLSearchParams({ q: query.slice(0, 300), count: "8", country: country === "GB" ? "GB" : country, safesearch: "moderate" });
  const response = await request("https://api.search.brave.com/res/v1/web/search?" + params, {
    headers: { Accept: "application/json", "X-Subscription-Token": key },
    signal: AbortSignal.timeout(8000), redirect: "manual", cache: "no-store",
  });
  if (response.status === 429) throw new Error("Search quota or rate limit reached");
  if (!response.ok) throw new Error("Search returned HTTP " + response.status);
  const json = await response.json() as { web?: { results?: { url?: unknown }[] } };
  return (json.web?.results ?? []).map((result) => result.url).filter((url): url is string => typeof url === "string").slice(0, 8);
}

const describe = (lead: LeadFacts) => JSON.stringify({ name: lead.name, city: lead.city, country: lead.country, address: lead.address || undefined,
  phone: lead.phone || undefined, listed_profile: lead.website || undefined });

function firstJson(text: string): Record<string, unknown> | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try { return JSON.parse(match[0]) as Record<string, unknown>; } catch { return null; }
}

export function cleanUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const candidate = /^https?:\/\//i.test(text) ? text : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text) ? "https://" + text : null;
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".") || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

// Gemini models the key can use, rotated so no single model's free allowance is used up first. Models that
// cannot search (embeddings, images, audio, Gemma...) are skipped. The list is refreshed hourly.
const notForSearch = /(embedding|image|imagen|veo|tts|audio|live|native|aqa|gemma|robotics|computer-use|learnlm|thinking-exp)/i;
let modelCache: { at: number; models: string[] } | null = null;
let rotation = 0;
export async function searchModels(request: typeof fetch = fetch): Promise<string[]> {
  if (modelCache && Date.now() - modelCache.at < 3_600_000) return modelCache.models;
  const models: string[] = [];
  let pageToken = "";
  for (let page = 0; page < 3; page++) {
    const response = await request("https://generativelanguage.googleapis.com/v1beta/models?" + new URLSearchParams({ pageSize: "200", ...(pageToken ? { pageToken } : {}) }), {
      headers: { "x-goog-api-key": process.env.GEMINI_API_KEY! }, signal: AbortSignal.timeout(10_000), redirect: "manual", cache: "no-store",
    });
    if (!response.ok) throw new Error("Could not list Gemini models (HTTP " + response.status + ")");
    const json = await response.json() as { models?: { name?: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string };
    for (const model of json.models ?? []) {
      const name = (model.name ?? "").replace(/^models\//, "");
      if (name.startsWith("gemini") && !notForSearch.test(name) && model.supportedGenerationMethods?.includes("generateContent")) models.push(name);
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  // Lighter models first: they have the largest free allowances.
  const weight = (name: string) => (name.includes("flash-lite") ? 0 : name.includes("flash") ? 1 : 2);
  const sorted = [...new Set(models)].sort((a, b) => weight(a) - weight(b) || b.localeCompare(a));
  if (!sorted.length) throw new Error("No Gemini model on this key can run a Google search");
  modelCache = { at: Date.now(), models: sorted };
  return sorted;
}

type GroundedResponse = { candidates?: { content?: { parts?: { text?: string }[] };
  groundingMetadata?: { groundingChunks?: { web?: { uri?: string; title?: string } }[]; webSearchQueries?: string[] } }[] };

// Gemini searches Google and reports the business's own website (if any). Each request tries the next model in
// the rotation and moves on when a model is out of free allowance, unavailable, or answers without searching.
// Grounding sources are redirect links whose titles are the result domains, so those domains become candidates.
export async function googleSearch(lead: LeadFacts, request: typeof fetch = fetch, maxAttempts = 4): Promise<SearchResult> {
  const models = await searchModels(request);
  const prompt = "Search Google for this local business and find its OWN website (a site it controls, not Facebook, Instagram, Yelp, " +
    "Google Maps, directories, booking platforms or review sites).\nBusiness: " + describe(lead) +
    '\nReply with JSON only: {"own_website": "https://... or null", "other_sites": ["urls of directory or social pages seen"], "reason": "one short sentence"}';
  const failures: string[] = [];
  const start = rotation++;
  for (let attempt = 0; attempt < Math.min(maxAttempts, models.length); attempt++) {
    const model = models[(start + attempt) % models.length];
    let response: Response;
    try {
      response = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY! },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], tools: [{ google_search: {} }],
          generationConfig: { temperature: 0, maxOutputTokens: 1024 } }),
        signal: AbortSignal.timeout(25_000), redirect: "manual", cache: "no-store",
      });
    } catch (error) {
      failures.push(`${model}: ${error instanceof Error ? error.message.slice(0, 60) : "failed"}`);
      continue;
    }
    if (!response.ok) {
      failures.push(`${model}: ${response.status === 429 ? "free limit reached" : "HTTP " + response.status}`);
      continue;
    }
    const candidate = (await response.json() as GroundedResponse).candidates?.[0];
    if (!candidate?.groundingMetadata?.webSearchQueries?.length) {
      failures.push(`${model}: answered without searching Google`);
      continue;
    }
    const text = (candidate.content?.parts ?? []).map((part) => part.text ?? "").join("");
    const parsed = firstJson(text) ?? {};
    const claimed = cleanUrl(parsed.own_website);
    const domains = (candidate.groundingMetadata.groundingChunks ?? []).map((chunk) => cleanUrl(chunk.web?.title)).filter((url): url is string => Boolean(url));
    const urls = [...new Set([claimed, ...domains].filter((url): url is string => Boolean(url)))].slice(0, 8);
    return { urls, claimed, provider: `Google (via Gemini, ${model})`, summary: (typeof parsed.reason === "string" ? parsed.reason : "").slice(0, 300) };
  }
  throw new Error("No Gemini model could search Google right now (" + failures.join("; ").slice(0, 300) + ")");
}

// OpenRouter double-checks a website Gemini found when the page check could not confirm it.
export function secondOpinionConfigured() {
  return Boolean(process.env.OPENROUTER_API_KEY);
}

export async function secondOpinion(lead: LeadFacts, url: string, evidence: string, request: typeof fetch = fetch): Promise<SecondOpinion> {
  const response = await request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.OPENROUTER_API_KEY, "X-Title": "LeadHunter AI" },
    body: JSON.stringify({ model: process.env.OPENROUTER_MODEL || "openrouter/free", max_tokens: 300, temperature: 0,
      messages: [
        { role: "system", content: "You judge whether a URL is a local business's OWN website. Directories, social profiles, marketplaces, " +
          "franchise parent sites and different businesses with similar names are NOT its own website. If unsure, say unsure. " +
          'Reply with JSON only: {"answer": "own" | "not_own" | "unsure", "reason": "short"}' },
        { role: "user", content: "Business: " + describe(lead) + "\nURL: " + url + "\nEvidence: " + evidence.slice(0, 1500) },
      ] }),
    signal: AbortSignal.timeout(30_000), redirect: "manual", cache: "no-store",
  });
  if (!response.ok) throw new Error("OpenRouter HTTP " + response.status);
  const json = await response.json() as { choices?: { message?: { content?: string } }[] };
  const answer = firstJson(json.choices?.[0]?.message?.content ?? "")?.answer;
  return answer === "own" || answer === "not_own" ? answer : "unsure";
}
