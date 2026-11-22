"""Web search for deep research through free search services, used in turn so their free allowances last:

  Serper   (SERPER_API_KEY)   Google results, plus the website in Google's business panel; free starting credits
  SerpApi  (SERPAPI_API_KEY)  Google results, plus the business panel; small free monthly allowance
  Tavily   (TAVILY_API_KEY)   web search built for AI research; free monthly allowance

A service that refuses a key or runs out of free searches is skipped for the rest of the run. Results are saved in the
database (search_cache) for 30 days, so the same search never uses the allowance twice.
"""
from __future__ import annotations

import json
import os

import aiohttp

COUNTRY = {"US": "us", "GB": "uk", "CA": "ca", "AU": "au"}


def _clean(results: list[dict]) -> list[dict]:
    out, seen = [], set()
    for item in results:
        url = (item.get("url") or "").strip()
        if url.startswith(("http://", "https://")) and url not in seen:
            seen.add(url)
            out.append({"title": (item.get("title") or "")[:200], "url": url[:500], "snippet": (item.get("snippet") or "")[:400]})
    return out[:10]


class WebSearch:
    def __init__(self, session: aiohttp.ClientSession, conn=None, log=print):
        self.session, self.conn, self.log = session, conn, log
        keys = {"serper": os.environ.get("SERPER_API_KEY", "").strip(), "serpapi": os.environ.get("SERPAPI_API_KEY", "").strip(),
                "tavily": os.environ.get("TAVILY_API_KEY", "").strip()}
        self.keys = {name: key for name, key in keys.items() if key}
        self.disabled: dict[str, str] = {}
        self.turn = 0
        self.used: dict[str, int] = {}
        self.cache_hits = 0

    def available(self) -> list[str]:
        return [name for name in self.keys if name not in self.disabled]

    def _cached(self, query: str, country: str):
        if not self.conn:
            return None
        row = self.conn.execute("""select provider, results from public.search_cache where query = %s and country = %s
                                   and created_at > now() - interval '30 days'""", (query, country)).fetchone()
        return {"provider": row[0], **row[1]} if row else None

    def _store(self, query: str, country: str, provider: str, outcome: dict) -> None:
        if not self.conn:
            return
        from psycopg.types.json import Jsonb
        self.conn.execute("""insert into public.search_cache (query, country, provider, results) values (%s, %s, %s, %s)
                             on conflict (query, country) do update set provider = excluded.provider, results = excluded.results,
                               created_at = now()""",
                          (query, country, provider, Jsonb({"results": outcome["results"], "panel": outcome["panel"]})))

    async def search(self, query: str, country: str = "US") -> dict | None:
        """{"provider", "results": [{title, url, snippet}], "panel": website from Google's business panel or None}, or None."""
        cached = self._cached(query, country)
        if cached:
            self.cache_hits += 1
            return cached
        for _ in range(len(self.keys)):
            names = self.available()
            if not names:
                return None
            name = names[self.turn % len(names)]
            self.turn += 1
            try:
                outcome = await getattr(self, "_" + name)(query, country)
            except _Refused as refusal:
                self.disabled[name] = str(refusal)
                self.log(f"Search service {name} skipped for this run: {refusal}")
                continue
            except Exception as error:  # noqa: BLE001 - a slow or failing service: try the next one
                self.log(f"Search service {name} failed for one search: {str(error)[:120]}")
                continue
            self.used[name] = self.used.get(name, 0) + 1
            outcome = {"provider": name, "results": _clean(outcome["results"]), "panel": outcome.get("panel")}
            self._store(query, country, name, outcome)
            return outcome
        return None

    async def _post(self, url: str, **kwargs) -> dict:
        async with self.session.post(url, timeout=aiohttp.ClientTimeout(total=30), **kwargs) as response:
            return await self._read(response)

    async def _get(self, url: str, **kwargs) -> dict:
        async with self.session.get(url, timeout=aiohttp.ClientTimeout(total=30), **kwargs) as response:
            return await self._read(response)

    @staticmethod
    async def _read(response) -> dict:
        text = await response.text()
        if response.status in (401, 403):
            raise _Refused(f"the key was refused (HTTP {response.status})")
        if response.status in (402, 429, 432, 433):
            raise _Refused(f"free searches used up or rate-limited (HTTP {response.status})")
        if response.status >= 400:
            raise RuntimeError(f"HTTP {response.status}: {text[:120]}")
        data = json.loads(text or "{}")
        if isinstance(data, dict) and data.get("error") and "run out" in str(data.get("error")).lower():
            raise _Refused("free searches used up")
        return data

    async def _serper(self, query: str, country: str) -> dict:
        data = await self._post("https://google.serper.dev/search", headers={"X-API-KEY": self.keys["serper"]},
                                json={"q": query, "gl": COUNTRY.get(country, "us"), "num": 10})
        panel = (data.get("knowledgeGraph") or {}).get("website")
        results = [{"title": r.get("title"), "url": r.get("link"), "snippet": r.get("snippet")} for r in data.get("organic") or []]
        results += [{"title": p.get("title"), "url": p.get("website"), "snippet": p.get("address")} for p in data.get("places") or [] if p.get("website")]
        return {"results": results, "panel": panel}

    async def _serpapi(self, query: str, country: str) -> dict:
        data = await self._get("https://serpapi.com/search.json", params={"engine": "google", "q": query, "gl": COUNTRY.get(country, "us"),
                                                                           "num": "10", "api_key": self.keys["serpapi"]})
        if data.get("error") and "hasn't returned any results" not in str(data.get("error")):
            raise _Refused(str(data["error"])[:120]) if "searches" in str(data["error"]).lower() else RuntimeError(str(data["error"])[:120])
        panel = (data.get("knowledge_graph") or {}).get("website")
        results = [{"title": r.get("title"), "url": r.get("link"), "snippet": r.get("snippet")} for r in data.get("organic_results") or []]
        local = (data.get("local_results") or {})
        for place in (local.get("places") if isinstance(local, dict) else local) or []:
            website = (place.get("links") or {}).get("website") if isinstance(place, dict) else None
            if website:
                results.append({"title": place.get("title"), "url": website, "snippet": place.get("address")})
        return {"results": results, "panel": panel}

    async def _tavily(self, query: str, country: str) -> dict:
        data = await self._post("https://api.tavily.com/search", headers={"Authorization": "Bearer " + self.keys["tavily"]},
                                json={"query": query, "max_results": 8, "search_depth": "basic"})
        results = [{"title": r.get("title"), "url": r.get("url"), "snippet": r.get("content")} for r in data.get("results") or []]
        return {"results": results, "panel": None}


class _Refused(Exception):
    pass


def prune_cache(conn) -> None:
    conn.execute("delete from public.search_cache where created_at < now() - interval '45 days'")

