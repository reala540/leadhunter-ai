// Deep research runs on GitHub Actions (scripts/deep_research.py), where AI models have as long as they need.
// The app queues businesses in the database and, if a GitHub token is configured, starts a run straight away;
// otherwise the queued businesses are researched in the next automatic run (twice a day).
export function researchDispatchConfigured() {
  return Boolean(process.env.GITHUB_DISPATCH_TOKEN && process.env.GITHUB_REPOSITORY);
}

export async function startResearchRun(request: typeof fetch = fetch): Promise<boolean> {
  if (!researchDispatchConfigured()) return false;
  const repository = process.env.GITHUB_REPOSITORY!;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) return false;
  try {
    const response = await request(`https://api.github.com/repos/${repository}/actions/workflows/deep-research.yml/dispatches`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + process.env.GITHUB_DISPATCH_TOKEN,
        "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "LeadHunter" },
      body: JSON.stringify({ ref: "main", inputs: { queued_only: true, limit: "100" } }),
      signal: AbortSignal.timeout(10_000), redirect: "manual", cache: "no-store",
    });
    if (!response.ok) console.error(JSON.stringify({ event: "research_dispatch_failed", status: response.status }));
    return response.ok;
  } catch {
    return false;
  }
}

export const researchLabels = {
  website: "Deep research: has a website",
  none: "Deep research: no official website found in this search",
  unsure: "Deep research: possible website — you decide",
} as const;
