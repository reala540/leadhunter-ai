// Optional web search through the Brave Search API. Without BRAVE_SEARCH_API_KEY, verification
// relies on the source link and name-derived domain checks only.
export function searchConfigured() {
  return Boolean(process.env.BRAVE_SEARCH_API_KEY);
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
