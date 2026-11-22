#!/usr/bin/env python3
"""Deep research: AI models search Google for a business's own website (runs in GitHub Actions).

For each business:
  1. Gemini searches Google (Grounding with Google Search, free tier) with several search terms built from everything
     known about the business: name + city + category, the address, the phone number, the email address and the
     email's domain. A second Gemini model searches again from a different angle when the first finds nothing certain.
  2. Every website the searches turn up (plus the email's own domain) is opened and checked for the business's
     phone, email, street address, name and town (scripts/webcheck.py rules).
  3. Other AI models (Cloudflare Workers AI, OpenRouter, Gemini without search) judge, at the same time, whether each
     unconfirmed site really belongs to the business.
  4. Verdict:
       website  a site was found AND confirmed: the page shows the business's phone/email/address with its name, or at
                least two judges agree it is theirs and none disagrees
       unsure   some evidence but no agreement: a person decides
       none     no website of its own found in this search

Keys (GitHub Actions secrets; any that are missing are skipped):
  GEMINI_API_KEY / GEMINI_API_KEYS (comma-separated), OPENROUTER_API_KEY / OPENROUTER_API_KEYS,
  CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_AI_TOKEN.
Only free allowances are used: Gemini projects must stay without billing, so going over a limit fails instead of
charging. A run stops early when every Gemini model is out of free searches.

Usage:
  DATABASE_URL=... python scripts/deep_research.py --limit 300          # queued first, then the best candidates
  DATABASE_URL=... python scripts/deep_research.py --queued-only        # only what you asked for in the app
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import os
import random
import re
import sys
import time
from collections import Counter
from urllib.parse import urlparse

import aiohttp

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import webcheck  # noqa: E402
from web_search import WebSearch, prune_cache  # noqa: E402
from notify import telegram  # noqa: E402

GEMINI_API = "https://generativelanguage.googleapis.com/v1beta"
FREE_MAIL = {"gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "ymail.com", "hotmail.com", "hotmail.co.uk", "outlook.com",
             "live.com", "live.co.uk", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "protonmail.com", "proton.me",
             "gmx.com", "gmx.net", "mail.com", "zoho.com", "btinternet.com", "sky.com", "talktalk.net", "virginmedia.com",
             "ntlworld.com", "bigpond.com", "bigpond.net.au", "optusnet.com.au", "shaw.ca", "rogers.com", "sympatico.ca",
             "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "cox.net", "charter.net", "earthlink.net", "bellsouth.net",
             "yandex.com", "qq.com"}
NOT_FOR_SEARCH = re.compile(r"(embedding|image|imagen|veo|tts|audio|live|native|aqa|gemma|robotics|computer-use|learnlm|thinking-exp)", re.I)
CLOUDFLARE_FALLBACK = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct-fast", "@cf/mistralai/mistral-small-3.1-24b-instruct"]


def log(message: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {message}", flush=True)


def keys(*names: str) -> list[str]:
    found: list[str] = []
    for name in names:
        for value in re.split(r"[\s,]+", os.environ.get(name, "")):
            if value and value not in found:
                found.append(value)
    return found


def first_json(text: str) -> dict:
    match = re.search(r"\{[\s\S]*\}", text or "")
    if not match:
        return {}
    try:
        value = json.loads(match.group(0))
        return value if isinstance(value, dict) else {}
    except ValueError:
        return {}


def clean_url(value) -> str | None:
    if not isinstance(value, str) or not value.strip() or value.strip().lower() in ("null", "none", "n/a"):
        return None
    return webcheck.safe_url(value.strip())


def host_of(url: str) -> str:
    return (urlparse(url).hostname or "").lower().removeprefix("www.")


def email_domain(email: str | None) -> str | None:
    if not email or "@" not in email:
        return None
    domain = email.rsplit("@", 1)[1].strip().lower().rstrip(".")
    return None if domain in FREE_MAIL or "." not in domain or webcheck.is_third_party(domain) else domain


def search_terms(business: dict) -> tuple[list[str], list[str]]:
    """Two sets of Google searches: (name, place and category), then (contact details)."""
    name, city, category = business["name"], business.get("city") or "", (business.get("category") or "").replace("_", " ")
    region = business.get("region") or ""
    first = [f'"{name}" {city} {category} website', f"{name} {city} {region}".strip()]
    if business.get("address"):
        first.append(f'"{name}" "{business["address"]}"')
    second: list[str] = []
    if business.get("email"):
        second.append(f'"{business["email"]}"')
    domain = email_domain(business.get("email"))
    if domain:
        second.append(domain)
    if business.get("phone"):
        second.append(f'"{business["phone"]}" {name}')
    second.append(f"{name} {city} official site")
    return [" ".join(term.split()) for term in first], [" ".join(term.split()) for term in second]


def facts(business: dict) -> str:
    return json.dumps({key: business.get(key) or None for key in ("name", "category", "address", "city", "region", "country", "phone", "email")})


class OutOfSearches(Exception):
    pass


class Models:
    """Free AI models, rotated: Gemini (searches Google, and judges) on every key, Cloudflare Workers AI and OpenRouter (judges)."""

    def __init__(self, session: aiohttp.ClientSession):
        self.session = session
        self.gemini_keys = keys("GEMINI_API_KEYS", "GEMINI_API_KEY")
        self.openrouter_keys = keys("OPENROUTER_API_KEYS", "OPENROUTER_API_KEY")
        self.openrouter_model = os.environ.get("OPENROUTER_MODEL", "").strip() or "openrouter/free"
        self.cloudflare_account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
        self.cloudflare_token = os.environ.get("CLOUDFLARE_AI_TOKEN", "").strip() or os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        self.searchers: list[tuple[str, str]] = []  # (key, model)
        self.cloudflare_models: list[str] = []
        self.cooldown: dict[tuple[str, str], float] = {}
        self.strikes: Counter = Counter()
        self.blocked: set[tuple[str, str]] = set()
        self.turn = 0
        self.used: Counter = Counter()
        self.good: set[tuple[str, str]] = set()
        self.plain: list[tuple[str, str]] = []
        self.reported: set[str] = set()

    async def setup(self) -> None:
        for key in self.gemini_keys:
            try:
                for model in await self._gemini_models(key):
                    self.searchers.append((key, model))
            except Exception as error:  # noqa: BLE001
                log(f"A Gemini key could not list its models: {str(error)[:120]}")
        weight = lambda model: 0 if "flash-lite" in model else 1 if "flash" in model else 2
        self.searchers.sort(key=lambda pair: weight(pair[1]))
        self.plain = [pair for pair in self.searchers if "flash" in pair[1]] or list(self.searchers)
        # Google Search needs an allowance Google does not give every project: test each key once and keep searching only
        # with keys that can.
        for index, key in enumerate(self.gemini_keys, start=1):
            if not await self._can_search(key):
                self.searchers = [pair for pair in self.searchers if pair[0] != key]
                log(f"Gemini key {index}: answers normally, but Google refuses its Google searches (no free search allowance on this project)")
        if self.cloudflare_account and self.cloudflare_token:
            self.cloudflare_models = await self._cloudflare_models()
        log(f"Models: {len(self.searchers)} Gemini (key, model) pairs that can search Google; {len(self.plain)} Gemini for answers; "
            f"{len(self.cloudflare_models)} Cloudflare; OpenRouter {'on' if self.openrouter_keys else 'off'}")
        if not self.searchers:
            log("No key can search Google, so research uses the AI models' own knowledge plus website checks (no Google search).")

    def thinkers(self) -> int:
        return len(self.plain) + len(self.cloudflare_models) + len(self.openrouter_keys)

    async def _can_search(self, key: str) -> bool:
        models = [model for k, model in self.searchers if k == key]
        model = next((m for m in models if "flash-lite" in m and "preview" not in m), None) or next((m for m in models if "flash" in m), None)
        if not model:
            return False
        try:
            async with self.session.post(f"{GEMINI_API}/models/{model}:generateContent", headers={"x-goog-api-key": key},
                                         json={"contents": [{"role": "user", "parts": [{"text": "What is the official website of the Eiffel Tower?"}]}],
                                               "tools": [{"google_search": {}}], "generationConfig": {"maxOutputTokens": 200}},
                                         timeout=aiohttp.ClientTimeout(total=60)) as response:
                return response.status != 429 or "billing" not in (await response.text()).lower()
        except Exception:  # noqa: BLE001 - unknown: keep the key and let the normal rotation decide
            return True

    async def suggest(self, business: dict) -> list[tuple[str, str]]:
        """Without Google: each AI model names websites it believes belong to the business, from what it knows. Every
        suggestion is then opened and checked, so a wrong guess cannot mark a business."""
        prompt = ("Business: " + facts(business) + "\n\nFrom what you know, what is this business's OWN website (its own domain, or its own "
                  "page on a website builder)? Not Facebook, Instagram, Yelp, directories or booking platforms. Consider the email "
                  "address's domain. Only list a site if you have a real reason to think it is theirs; an empty list is fine.\n"
                  'Reply with JSON only: {"websites": ["https://..."], "reason": "short"}')
        system = "You help verify local business websites. Never invent websites; every answer is checked by visiting it."
        calls = []
        if self.plain:
            calls.append(("Gemini", self._gemini_judge(system, prompt)))
        if self.cloudflare_models:
            model = random.choice(self.cloudflare_models)
            calls.append(("Cloudflare " + model, self._cloudflare(model, system, prompt)))
        if self.openrouter_keys:
            calls.append(("OpenRouter", self._openrouter(random.choice(self.openrouter_keys), system, prompt)))
        answers = await asyncio.gather(*(call for _, call in calls), return_exceptions=True)
        found: list[tuple[str, str]] = []
        for (name, _), answer in zip(calls, answers):
            if isinstance(answer, str):
                for url in (first_json(answer).get("websites") or [])[:3]:
                    clean = clean_url(url)
                    if clean:
                        found.append((clean, name))
                self.used[name.split(" ")[0] + " (knowledge)"] += 1
        return found

    async def _gemini_models(self, key: str) -> list[str]:
        models, token = [], ""
        for _ in range(3):
            params = {"pageSize": "200", **({"pageToken": token} if token else {})}
            async with self.session.get(f"{GEMINI_API}/models", params=params, headers={"x-goog-api-key": key},
                                        timeout=aiohttp.ClientTimeout(total=20)) as response:
                if response.status != 200:
                    raise RuntimeError(f"HTTP {response.status}")
                data = await response.json()
            for model in data.get("models", []):
                name = (model.get("name") or "").removeprefix("models/")
                if name.startswith("gemini") and not NOT_FOR_SEARCH.search(name) and "generateContent" in (model.get("supportedGenerationMethods") or []):
                    models.append(name)
            token = data.get("nextPageToken") or ""
            if not token:
                break
        return list(dict.fromkeys(models))

    async def _cloudflare_models(self) -> list[str]:
        try:
            async with self.session.get(f"https://api.cloudflare.com/client/v4/accounts/{self.cloudflare_account}/ai/models/search",
                                        params={"task": "Text Generation", "per_page": "100"},
                                        headers={"Authorization": "Bearer " + self.cloudflare_token}, timeout=aiohttp.ClientTimeout(total=20)) as response:
                data = await response.json(content_type=None)
            names = [model.get("name", "") for model in data.get("result") or []]
            usable = [name for name in names if "instruct" in name and not re.search(r"coder|guard|vision|math|awq", name)]
            return usable or CLOUDFLARE_FALLBACK
        except Exception as error:  # noqa: BLE001
            log(f"Cloudflare models could not be listed ({str(error)[:80]}); using defaults")
            return CLOUDFLARE_FALLBACK

    def _next_searcher(self, avoid: set[str]) -> tuple[str, str] | None:
        """Next (key, model) to try: models that have already searched successfully first (rotating among them), then the rest."""
        now = time.time()
        available = [pair for pair in self.searchers if pair not in self.blocked]
        if not available:
            raise OutOfSearches("Every Gemini model is out of free Google searches for today")
        ready = [pair for pair in available if self.cooldown.get(pair, 0) <= now and pair[1] not in avoid]
        if not ready:
            return None
        proven = [pair for pair in ready if pair in self.good]
        pool = proven or ready
        pair = pool[self.turn % len(pool)]
        self.turn += 1
        return pair

    def _failed(self, model: str, reason: str) -> None:
        # Each model's first failure is logged, so a run that finds nothing explains why.
        if model not in self.reported:
            self.reported.add(model)
            log(f"Gemini {model} could not search: {reason[:220]}")

    async def google(self, business: dict, terms: list[str], avoid: set[str]) -> dict | None:
        """One Gemini model searches Google with the given terms. Returns None if no model could search."""
        prompt = ("Research whether this local business has its OWN website. Use Google Search. Run these searches, and any others that help:\n"
                  + "\n".join(f"- {term}" for term in terms) +
                  "\n\nBusiness: " + facts(business) +
                  "\n\nIts own website means a site the business controls: its own domain, or its own page on a website builder "
                  "(Wix, Square, WordPress.com, Weebly, GoDaddy...). NOT Facebook, Instagram, Yelp, Google Maps, directories, booking "
                  "platforms, review sites, a parent chain's site, or a different business with a similar name.\n"
                  'Reply with JSON only: {"own_website": "https://... or null", "possible_websites": ["other sites that might be '
                  'theirs"], "evidence": "what links the site to this business (phone, address, name, town)", "confidence": "high|medium|low"}')
        for _ in range(40):
            pair = self._next_searcher(avoid)
            if pair is None:
                await asyncio.sleep(15)
                continue
            key, model = pair
            try:
                async with self.session.post(f"{GEMINI_API}/models/{model}:generateContent", headers={"x-goog-api-key": key},
                                             json={"contents": [{"role": "user", "parts": [{"text": prompt}]}], "tools": [{"google_search": {}}],
                                                   "generationConfig": {"temperature": 0, "maxOutputTokens": 2048}},
                                             timeout=aiohttp.ClientTimeout(total=120)) as response:
                    status = response.status
                    data = await response.json(content_type=None) if status == 200 else await response.text()
            except Exception as error:  # noqa: BLE001 - slow or unreachable model: try the next one
                self._failed(model, f"no answer ({type(error).__name__})")
                self.cooldown[pair] = time.time() + 30
                continue
            if status == 429:
                text = str(data)
                self.strikes[pair] += 1
                self._failed(model, "free limit reached (HTTP 429) " + " ".join(re.findall(r'"message":\s*"([^"]{0,160})', text)[:1]))
                if self.strikes[pair] >= 3 or re.search(r"limit:\s*0\b|PerDay", text):
                    self.blocked.add(pair)
                else:
                    self.cooldown[pair] = time.time() + 65
                continue
            if status != 200:
                self._failed(model, f"HTTP {status} " + " ".join(re.findall(r'"message":\s*"([^"]{0,160})', str(data))[:1]))
                if status in (400, 403, 404):
                    self.blocked.add(pair)  # the model or key cannot do this at all
                else:
                    self.cooldown[pair] = time.time() + 60
                continue
            self.strikes[pair] = 0
            candidate = (data.get("candidates") or [{}])[0]
            grounding = candidate.get("groundingMetadata") or {}
            if not grounding.get("webSearchQueries"):
                self._failed(model, "answered without searching Google")
                if pair not in self.good:
                    self.blocked.add(pair)  # this model answers without searching: no use for research
                continue
            self.good.add(pair)
            self.used[model] += 1
            text = "".join(part.get("text", "") for part in (candidate.get("content") or {}).get("parts") or [])
            parsed = first_json(text)
            sources = [clean_url(chunk.get("web", {}).get("title")) for chunk in grounding.get("groundingChunks") or []]
            return {"model": model, "own": clean_url(parsed.get("own_website")),
                    "possible": [url for url in (clean_url(u) for u in (parsed.get("possible_websites") or [])[:5]) if url],
                    "sources": [url for url in sources if url][:6], "evidence": str(parsed.get("evidence") or "")[:400],
                    "confidence": str(parsed.get("confidence") or "")[:10], "queries": grounding.get("webSearchQueries")[:6]}
        return None

    async def judges(self, business: dict, url: str, evidence: str) -> list[tuple[str, str]]:
        """Ask every available judge at the same time. Returns [(judge, own|not_own|unsure)]."""
        prompt = ("Business: " + facts(business) + "\nWebsite: " + url + "\nEvidence: " + evidence[:2500] +
                  "\n\nIs this website the business's OWN website (a site it controls)? Directories, social profiles, marketplaces, "
                  "booking platforms, a parent chain's site, a web designer's site, and a different business with a similar name are NOT. "
                  'If unsure, say unsure. Reply with JSON only: {"answer": "own" | "not_own" | "unsure", "reason": "short"}')
        system = "You check whether a website belongs to a specific local business. Be strict and factual."
        calls = []
        if self.cloudflare_models:
            calls.append(("Cloudflare " + (model := random.choice(self.cloudflare_models)), self._cloudflare(model, system, prompt)))
        if self.openrouter_keys:
            calls.append(("OpenRouter", self._openrouter(random.choice(self.openrouter_keys), system, prompt)))
        if self.plain:
            calls.append(("Gemini", self._gemini_judge(system, prompt)))
        answers = await asyncio.gather(*(call for _, call in calls), return_exceptions=True)
        votes = []
        for (name, _), answer in zip(calls, answers):
            if isinstance(answer, str):
                value = first_json(answer).get("answer")
                votes.append((name, value if value in ("own", "not_own") else "unsure"))
        return votes

    async def _cloudflare(self, model: str, system: str, prompt: str) -> str:
        async with self.session.post(f"https://api.cloudflare.com/client/v4/accounts/{self.cloudflare_account}/ai/run/{model}",
                                     headers={"Authorization": "Bearer " + self.cloudflare_token},
                                     json={"messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}], "max_tokens": 300},
                                     timeout=aiohttp.ClientTimeout(total=60)) as response:
            data = await response.json(content_type=None)
        result = data.get("result") or {}
        if isinstance(result.get("response"), str):
            return result["response"]
        if isinstance(result.get("response"), dict):
            return json.dumps(result["response"])
        return ((result.get("choices") or [{}])[0].get("message") or {}).get("content") or ""

    async def _openrouter(self, key: str, system: str, prompt: str) -> str:
        async with self.session.post("https://openrouter.ai/api/v1/chat/completions", headers={"Authorization": "Bearer " + key, "X-Title": "LeadHunter AI"},
                                     json={"model": self.openrouter_model, "max_tokens": 300, "temperature": 0,
                                           "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}]},
                                     timeout=aiohttp.ClientTimeout(total=60)) as response:
            data = await response.json(content_type=None)
        return ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""

    async def _gemini_judge(self, system: str, prompt: str) -> str:
        # Judging needs no Google search, so it uses the separate (larger) plain allowance.
        key, _ = random.choice(self.plain) if self.plain else (random.choice(self.gemini_keys), "")
        models = [model for k, model in self.plain if k == key] or ["gemini-flash-lite-latest"]
        async with self.session.post(f"{GEMINI_API}/models/{random.choice(models)}:generateContent", headers={"x-goog-api-key": key},
                                     json={"systemInstruction": {"parts": [{"text": system}]}, "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                                           "generationConfig": {"temperature": 0, "maxOutputTokens": 300, "responseMimeType": "application/json"}},
                                     timeout=aiohttp.ClientTimeout(total=60)) as response:
            data = await response.json(content_type=None)
        return "".join(part.get("text", "") for part in ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or [])


# Domain marketplaces: a page here means the address is for sale, not a business's website.
FOR_SALE_HOSTS = ("hugedomains.com", "sedo.com", "afternic.com", "dan.com", "atom.com", "squadhelp.com", "buydomains.com",
                  "domainmarket.com", "undeveloped.com", "brandbucket.com", "brandpa.com", "efty.com", "spaceship.com", "parkingcrew.net",
                  "bodis.com", "sav.com", "domainnamesales.com")


def for_sale(url: str) -> bool:
    host = host_of(url)
    return any(host == domain or host.endswith("." + domain) for domain in FOR_SALE_HOSTS) or \
        bool(re.search(r"(^|\.)godaddy\.com$", host) and re.search(r"forsale|domain_profile|/domainsearch", url, re.I))


async def inspect_page(checker: webcheck.Checker, business: dict, url: str) -> dict:
    """Open a candidate website and look for the business's details on it."""
    if for_sale(url):
        return {"url": url, "verdict": "parked", "reason": "The address is a domain for sale, not a website.", "evidence": ""}
    try:
        page = await asyncio.wait_for(checker.fetch(url, business.get("country", "US")), 30)
    except Exception as error:  # noqa: BLE001
        return {"url": url, "verdict": "unreachable", "reason": str(error)[:120], "evidence": ""}
    final = page.final_url
    if for_sale(final):
        return {"url": final, "verdict": "parked", "reason": "The address redirects to a domain-for-sale page, not a website.", "evidence": ""}
    if page.status >= 400:
        return {"url": final, "verdict": "unreachable", "reason": f"HTTP {page.status}", "evidence": ""}
    if webcheck.is_third_party(host_of(final)):
        return {"url": final, "verdict": "third_party", "reason": "A directory or social profile, not its own website.", "evidence": ""}
    verdict, score, reasons = webcheck.assess(business, page)
    domain = email_domain(business.get("email"))
    if domain and verdict == "ambiguous" and (host_of(final) == domain or host_of(final).endswith("." + domain)) \
            and webcheck.assess_name_only(business, page):
        verdict = "owned"
        reasons.append("The business's email address uses this website's domain.")
    evidence = f"Page title: {page.title[:200]}. Findings: {' '.join(reasons)} Page text starts: {page.text[:900]}"
    return {"url": final, "verdict": verdict, "score": score, "reason": " ".join(reasons)[:500], "evidence": evidence}


def decide(pages: list[dict], votes: dict[str, list[tuple[str, str]]]) -> tuple[str, str | None, str]:
    """Combine page checks and judges' votes into (website|unsure|none, url, note)."""
    pages = [page for page in pages if page["verdict"] not in ("listing", "third_party")]  # directories never count
    confirmed = next((page for page in pages if page["verdict"] == "owned"), None)
    if confirmed:
        return "website", confirmed["url"], "Confirmed on the site: " + confirmed["reason"]
    for page in pages:
        answers = [answer for _, answer in votes.get(page["url"], [])]
        own, against = answers.count("own"), answers.count("not_own")
        # A web address made from the business name that loads, with an AI check agreeing and none against.
        if page.get("named") and page["verdict"] in ("ambiguous", "unrelated") and own >= 1 and against == 0:
            names = ", ".join(name for name, answer in votes[page["url"]] if answer == "own")
            return "website", page["url"], f"The web address is the business's name; an AI check agrees ({names}). " + page.get("reason", "")
        # A web address made from the business name that Google returned for the business, but that blocks automated visits.
        if page.get("named") and page.get("from_google") and page["verdict"] == "unreachable" and against == 0 \
                and re.search(r"HTTP (401|403|406|429|503)|robots", page.get("reason", "")):
            return "website", page["url"], "Google returns this web address for the business and it is made from the business's name " \
                "(the site blocks automated visits, so its pages were not read)."
        # Two AI checks agreeing is enough only for a site named after the business, or a page that names it (which has
        # passed the homepage check). A page that never names the business on a differently named site is not enough.
        if own >= 2 and against == 0 and (page.get("named") or page["verdict"] == "ambiguous"):
            names = ", ".join(name for name, answer in votes[page["url"]] if answer == "own")
            return "website", page["url"], f"{own} AI checks agree it is the business's website ({names}). " + page.get("reason", "")
    for page in pages:
        answers = [answer for _, answer in votes.get(page["url"], [])]
        if "not_own" in answers and "own" not in answers:
            continue  # a judge says it belongs to someone else and none says it is theirs
        # A suggested site that exists but blocks automated visits (e.g. HTTP 403) is worth a look; one that does not load
        # at all (no such domain, page not found) is almost always a guess and is ignored.
        blocked = page["verdict"] == "unreachable" and bool(re.search(r"HTTP (401|403|406|429|503)|robots", page.get("reason", "")))
        if page["verdict"] == "ambiguous" or "own" in answers or (page.get("claimed") and blocked and "not_own" not in answers):
            return "unsure", page["url"], "Possible website, not confirmed: " + (page.get("reason") or "the AI checks disagree") + \
                (" Votes: " + ", ".join(f"{name}: {answer}" for name, answer in votes.get(page["url"], [])) if votes.get(page["url"]) else "")
    checked = len(pages)
    return "none", None, f"No official website found in this search ({checked} site{'s' if checked != 1 else ''} checked)."


async def site_is_about(checker: webcheck.Checker, business: dict, page: dict) -> None:
    """Downgrade a page to "listing" when its site's homepage does not name the business (a directory, blog or mall site)."""
    front = homepage(page["url"])
    try:
        home = await asyncio.wait_for(checker.fetch(front, business.get("country", "US")), 30)
        # The homepage's title must be about the business. Not its text: a mall or directory homepage lists many shops.
        distinctive = "".join(token for token in webcheck.slug_tokens(business["name"]) if token not in webcheck.GENERIC_WORDS)
        title = re.sub(r"[^a-z0-9]", "", home.title.lower())
        # Common words (nails, salon, cafe...) prove nothing: a booking site's title is full of them.
        words = [token for token in webcheck.name_tokens(business["name"]) if token not in webcheck.GENERIC_WORDS]
        whole = re.sub(r"[^a-z0-9]", "", business["name"].lower())
        about = (bool(words) and sum(1 for word in words if word in title) / len(words) >= 0.67) \
            or (len(distinctive) >= 4 and distinctive in title) or (len(whole) >= 4 and whole in title)
    except Exception:  # noqa: BLE001 - homepage unreadable: cannot show the site is the business's own
        about = False
    if not about:
        page["verdict"] = "listing"
        page["reason"] = "A page on another website that lists the business (its homepage is not about this business)."


def panel_hosts(google: list[dict]) -> set[str]:
    return {host_of(outcome["panel"]) for outcome in google if outcome.get("panel")}


def homepage(url: str) -> str:
    """The site's front page; for a website-builder site (name.wixsite.com/shop), the site's own first page."""
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if webcheck.is_hosted_site(host):
        first = next((part for part in parsed.path.split("/") if part), "")
        return f"{parsed.scheme}://{host}/{first + '/' if first else ''}"
    return f"{parsed.scheme}://{host}/"


def address_names_business(name: str, url: str) -> bool:
    """True when the web address is made from the business name: crowndonuts.com, crown-donuts.net, crowndonuts.square.site."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if webcheck.is_hosted_site(host):
        host = host + "/" + parsed.path.lower()
    compact = re.sub(r"[^a-z0-9]", "", host)
    tokens = webcheck.slug_tokens(name)
    slug = "".join(tokens)
    distinctive = [token for token in tokens if len(token) > 2 and token not in webcheck.GENERIC_WORDS]
    return (len(slug) >= 4 and slug in compact) or (len(distinctive) >= 2 and all(token in compact for token in distinctive))


def name_share(name: str, text: str) -> float:
    tokens = webcheck.name_tokens(name)
    lowered = (text or "").lower()
    return sum(1 for token in tokens if token in lowered) / len(tokens) if tokens else 0.0


async def search_google(web: WebSearch | None, business: dict) -> list[dict]:
    """Google search through the search services, stopping as soon as a search finds the business's own site. At most 3."""
    if not web or not web.available():
        return []
    name, city, region = business["name"], business.get("city") or "", business.get("region") or ""
    category = (business.get("category") or "").replace("_", " ")
    # 1. name + town + state (Google's business panel usually shows the website for this one)
    # 2. the phone number, else the email address (pages listing them often include the business's own site)
    # 3. only if still nothing of its own: name + town + "official website"
    queries = [" ".join(f'"{name}" {city} {region}'.split())]
    if business.get("phone"):
        queries.append(f'"{business["phone"]}"')
    elif business.get("email"):
        queries.append(f'"{business["email"]}"')
    queries.append(" ".join(f'"{name}" {city} {category} official website'.split()))

    def found_own(outcome: dict) -> bool:
        return bool(outcome.get("panel")) or any(not webcheck.is_third_party(host_of(r["url"])) and address_names_business(name, r["url"])
                                                 for r in outcome["results"])

    outcomes = []
    for query in queries:
        if any(found_own(outcome) for outcome in outcomes):
            break  # the first search already found a likely site of its own: save the second
        outcome = await web.search(query, business.get("country", "US"))
        if outcome:
            outcomes.append({**outcome, "query": query})
    return outcomes


async def research(models: Models, checker: webcheck.Checker, business: dict, web: WebSearch | None = None) -> dict | None:
    """Research one business. None means no AI model could help right now (nothing is recorded)."""
    first_terms, second_terms = search_terms(business)
    google = await search_google(web, business)
    # Which search results can be the business's own website:
    #  - the website in Google's business panel;
    #  - a result whose web address is made from the business name (crowndonuts.com, crown-donuts.wixsite.com/...).
    # Any other result can only count if the site's own homepage is about this business (see site_is_about): a directory
    # or blog page that lists the business shows its phone and address, but the directory's homepage is not about it.
    found_claimed = [url for url in (clean_url(outcome["panel"]) for outcome in google if outcome.get("panel")) if url]
    found_other: list[str] = []
    snippets: dict[str, str] = {}
    for outcome in google:
        for result in outcome["results"]:
            url = clean_url(result["url"])
            host = host_of(url) if url else ""
            if not url or webcheck.is_third_party(host) or for_sale(url):
                continue
            snippets.setdefault(host, f'{result["title"]} — {result["snippet"]}')
            if address_names_business(business["name"], url):
                found_claimed.append(url)
            else:
                found_other.append(url)
    searches = []
    if models.searchers:
        try:
            first = await models.google(business, first_terms, set())
            if first:
                searches.append(first)
            # A second model searches from the contact-details angle unless the first already found a clear answer.
            if not (first and first["own"] and first["confidence"] == "high"):
                second = await models.google(business, second_terms, {first["model"]} if first else set())
                if second:
                    searches.append(second)
        except OutOfSearches:
            pass
    # Every method contributes: the AI models' own knowledge runs alongside the Google results.
    suggestions = await models.suggest(business) if models.thinkers() else []
    if not searches and not suggestions and not google and not models.thinkers():
        return None
    claimed = [url for search in searches for url in [search["own"], *search["possible"]] if url] + [url for url, _ in suggestions] + found_claimed
    candidates = list(dict.fromkeys(claimed + [url for search in searches for url in search["sources"]] + found_other[:4]))
    listed = [business.get("website"), *(business.get("overture_websites") or [])]
    candidates += [url for url in (clean_url(value) for value in listed if value) if url]
    domain = email_domain(business.get("email"))
    if domain:
        candidates.append("https://" + domain + "/")
    # Likely domains made from the business name (e.g. 37hrd.co.uk), only those that exist.
    guesses = webcheck.domain_candidates(business["name"], business.get("country", "US"))[:8]
    exists = await asyncio.gather(*(checker.resolves(guess) for guess in guesses), return_exceptions=True)
    candidates += ["https://" + guess + "/" for guess, ok in zip(guesses, exists) if ok is True]
    seen, unique = set(), []
    for url in candidates:
        host = host_of(url)
        if host and host not in seen and not webcheck.is_third_party(host):
            seen.add(host)
            unique.append(url)
    pages = await asyncio.gather(*(inspect_page(checker, business, url) for url in unique[:8]))
    # A page on a site whose address is not made from the business name only counts if that site's homepage is about
    # this business: rules out directories, blogs, malls and booking sites.
    # This applies to the website in Google's business panel too: some businesses list a mall, booking or directory page.
    google_hosts = {host_of(r["url"]) for outcome in google for r in outcome["results"]} | panel_hosts(google)
    for page in pages:
        page["named"] = address_names_business(business["name"], page["url"])
        page["from_google"] = host_of(page["url"]) in google_hosts
    await asyncio.gather(*(site_is_about(checker, business, page) for page in pages
                           if page["verdict"] in ("owned", "ambiguous") and not page["named"]))
    claimed_hosts = {host_of(url) for url in claimed}
    for page, url in zip(pages, unique):
        page["claimed"] = host_of(url) in claimed_hosts
    # Judges look at every site that is not already confirmed or clearly someone else's.
    votes: dict[str, list[tuple[str, str]]] = {}
    if not any(page["verdict"] == "owned" for page in pages):
        to_judge = [page for page in pages if page["verdict"] == "ambiguous"
                    or ((page["claimed"] or page.get("named")) and page["verdict"] not in ("unreachable", "listing", "parked", "third_party"))][:3]
        notes = " ".join(search["evidence"] for search in searches)
        results = await asyncio.gather(*(models.judges(business, page["url"], page["evidence"] + (" What Google search said: " + notes if notes else "") +
                                                       (" Google result for this site: " + snippets[host_of(page["url"])] if host_of(page["url"]) in snippets else ""))
                                         for page in to_judge))
        votes = {page["url"]: result for page, result in zip(to_judge, results)}
    status, url, note = decide(list(pages), votes)
    providers = {"serper": "Serper", "serpapi": "SerpApi", "tavily": "Tavily"}
    how = "Google search" if searches else \
        "Google search via " + " and ".join(sorted({providers.get(o["provider"], o["provider"]) for o in google})) + " plus website checks" if google else \
        "AI knowledge and website checks (Google search unavailable)"
    others = sorted({host_of(r["url"]) for o in google for r in o["results"] if webcheck.is_third_party(host_of(r["url"]))})[:5]
    return {"status": status, "url": url,
            "note": (note + (f" Other pages found: {', '.join(others)}." if others else "") + f" Method: {how}.")[:1000],
            "models": [search["model"] for search in searches] + sorted({name for _, name in suggestions}),
            "queries": ([query for search in searches for query in search["queries"]] + [o["query"] for o in google])[:12]}


def due_businesses(conn, limit: int, queued_only: bool) -> list[dict]:
    """Queued saved leads and businesses first, then saved leads, then the best catalogue candidates."""
    rows: list[dict] = []
    lead_sql = """select b.id, b.identity, b.owner_id, b.name, b.category, b.address, b.city, b.region, b.country, b.phone, b.email,
                         b.website, null::text[] as overture_websites
                  from public.businesses b where {where} order by {order} limit %s"""
    rows += [{"kind": "lead", **row} for row in fetch(conn, lead_sql.format(
        where="b.research_requested_at is not null and (b.research_at is null or b.research_at < b.research_requested_at)",
        order="b.research_requested_at"), (limit,))]
    place_sql = """select p.id, p.identity, null::uuid as owner_id, p.name, p.category, p.address, coalesce(p.city_name, p.county_name, '') as city,
                          coalesce(p.subdivision_name, '') as region, p.country, coalesce(p.phone, p.overture_phones[1]) as phone,
                          coalesce(p.email, p.overture_emails[1]) as email, p.website, p.overture_websites
                   from public.places p where {where} order by {order} limit %s"""
    rows += [{"kind": "place", **row} for row in fetch(conn, place_sql.format(
        where="p.research_requested_at is not null and (p.research_at is null or p.research_at < p.research_requested_at)",
        order="p.research_requested_at"), (limit,))]
    if not queued_only:
        rows += [{"kind": "lead", **row} for row in fetch(conn, lead_sql.format(
            where="b.research_at is null and b.email is not null and b.website_verdict in ('unchecked', 'no_website_found', 'third_party_only') "
                  "and b.review_status not in ('poor_fit', 'do_not_contact') and b.stage = 'prospect'",
            order="b.discovered_at desc"), (limit,))]
        rows += [{"kind": "place", **row} for row in fetch(conn, place_sql.format(
            where="p.research_at is null and p.has_email and p.prospect_status in ('likely_prospect', 'social_only')",
            # The towns you are working on (businesses you saved in the last 30 days) first, then the best candidates.
            order="""(p.subdivision_name, coalesce(p.city_name, p.county_name)) in (select region, city from public.businesses
                       where discovered_at > now() - interval '30 days') desc, p.prospect_rank, p.contact_rank, p.id"""), (limit,))]
    unique, seen = [], set()
    for row in rows:
        if row["identity"] not in seen:
            seen.add(row["identity"])
            unique.append(row)
    return unique[:limit]


def fetch(conn, sql: str, params) -> list[dict]:
    cursor = conn.execute(sql, params)
    names = [column.name for column in cursor.description]
    return [dict(zip(names, row)) for row in cursor.fetchall()]


FINDING = {"website": "official_website", "none": "no_official_found", "unsure": "possible_website"}


def save(conn, business: dict, outcome: dict) -> None:
    from psycopg.types.json import Jsonb
    status, url, note = outcome["status"], outcome["url"], outcome["note"]
    now = dt.datetime.now(dt.timezone.utc)
    with conn.transaction():
        # The stored catalogue (every copy of this business) and the memory that survives re-imports.
        conn.execute("""insert into public.place_checks (identity, research_status, research_url, research_note, research_at)
                        values (%s, %s, %s, %s, %s)
                        on conflict (identity) do update set research_status = excluded.research_status, research_url = excluded.research_url,
                          research_note = excluded.research_note, research_at = excluded.research_at""",
                     (business["identity"], status, url, note, now))
        conn.execute("""update public.places set research_status = %s, research_url = %s, research_note = %s, research_at = %s
                        where identity = %s""", (status, url, note, now, business["identity"]))
        if status == "website":
            reason = "Deep research: " + note
            conn.execute("""update public.place_checks set web_status = 'owned', web_url = %s, web_reason = %s, web_checked_at = %s, web_attempts = 0
                            where identity = %s""", (url, reason[:1000], now, business["identity"]))
            conn.execute("""update public.places set web_status = 'owned', web_url = %s, web_reason = %s, web_checked_at = %s, web_attempts = 0
                            where identity = %s""", (url, reason[:1000], now, business["identity"]))
        elif status == "unsure":
            reason = "Deep research: " + note
            conn.execute("""update public.places set web_status = 'ambiguous', web_url = %s, web_reason = %s, web_checked_at = %s
                            where identity = %s and web_status is distinct from 'owned'""", (url, reason[:1000], now, business["identity"]))
        # Saved leads for this business.
        # Your own recorded finding always wins: the result is stored as evidence but does not change such a lead.
        leads = conn.execute("""select id, owner_id, website_verdict, exists (select 1 from public.verification_checks v
                                  where v.business_id = b.id and v.kind = 'manual') from public.businesses b where identity = %s""",
                             (business["identity"],)).fetchall()
        for lead_id, owner_id, verdict, decided_by_you in leads:
            conn.execute("""insert into public.verification_checks (owner_id, business_id, kind, method, url, verdict, reasoning, signals, checked_at)
                            values (%s, %s, 'website', 'deep_research', %s, %s, %s, %s, %s)""",
                         (owner_id, lead_id, url, FINDING[status], ("Deep research: " + note)[:2000],
                          Jsonb({"models": outcome["models"], "queries": outcome["queries"]}), now))
            conn.execute("update public.businesses set research_at = %s where id = %s", (now, lead_id))
            if decided_by_you:
                continue
            if status == "website":
                # A lead with a website is removed automatically, unless you already emailed it (then it stays as a record).
                emailed = conn.execute("""select exists (select 1 from public.messages where business_id = %s and status in ('sending', 'sent'))""",
                                       (lead_id,)).fetchone()[0]
                if not emailed:
                    conn.execute("delete from public.businesses where id = %s", (lead_id,))
                    outcome["removed"] = outcome.get("removed", 0) + 1
                    continue
                conn.execute("update public.businesses set website_verdict = 'owned', verified_website = %s, verified_at = %s where id = %s",
                             (url, now, lead_id))
                conn.execute("update public.messages set status = 'cancelled' where business_id = %s and status in ('draft', 'approved')", (lead_id,))
            elif status == "none":
                # No website found: qualified automatically, ready to draft.
                conn.execute("""update public.businesses set review_status = 'qualified'
                                where id = %s and review_status in ('new', 'reviewing')""", (lead_id,))
            elif status == "unsure" and verdict in ("unchecked", "no_website_found", "third_party_only"):
                conn.execute("update public.businesses set website_verdict = 'ambiguous', verified_website = %s, verified_at = %s where id = %s",
                             (url, now, lead_id))


async def run(conn, limit: int, queued_only: bool, concurrency: int) -> dict:
    from psycopg.types.json import Jsonb
    businesses = due_businesses(conn, limit, queued_only)
    log(f"Deep research: {len(businesses)} businesses due (limit {limit}{', queued only' if queued_only else ''})")
    if not businesses:
        return {}
    # "total" lets the app show progress (X of Y) while the run is going.
    run_id = conn.execute("insert into public.enrichment_runs (kind, region, summary) values ('research', %s, %s) returning id",
                          ("queued" if queued_only else "all", Jsonb({"total": len(businesses)}))).fetchone()[0]
    stats: Counter = Counter()
    done = 0
    stop = asyncio.Event()
    slots = asyncio.Semaphore(concurrency)
    async with aiohttp.ClientSession() as session, webcheck.Checker(concurrency=10, timeout=15) as checker:
        models = Models(session)
        await models.setup()
        web = WebSearch(session, conn, log)
        prune_cache(conn)
        log(f"Search services: {', '.join(web.available()) or 'none configured'}")
        if not models.thinkers() and not web.available():
            conn.execute("update public.enrichment_runs set status = 'failed', error = %s, finished_at = now() where id = %s",
                         ("No AI model is available. Add GEMINI_API_KEY (and optionally OpenRouter / Cloudflare keys) to the repository secrets.", run_id))
            log("No AI model is available: add GEMINI_API_KEY to the repository's Actions secrets.")
            telegram("⚠️ Deep research could not start: no working AI key. Check GEMINI_API_KEY in GitHub secrets.")
            return {}

        async def one(business: dict):
            nonlocal done
            async with slots:
                if stop.is_set():
                    return
                try:
                    outcome = await asyncio.wait_for(research(models, checker, business, web), 600)
                except OutOfSearches:
                    stop.set()
                    return
                except Exception as error:  # noqa: BLE001
                    stats["failed"] += 1
                    log(f"{business['name']}: research failed ({str(error)[:120]})")
                    return
                if outcome is None:
                    stats["no_search"] += 1
                    return
                save(conn, business, outcome)
                stats[outcome["status"]] += 1
                stats["leads_removed"] += outcome.get("removed", 0)
                done += 1
                log(f"{business['name']} ({business.get('city')}): {outcome['status']} {outcome['url'] or ''}")
                if done % 3 == 0:
                    conn.execute("update public.enrichment_runs set processed = %s, summary = %s where id = %s",
                                 (done, Jsonb({**dict(stats), "total": len(businesses)}), run_id))

        await asyncio.gather(*(one(business) for business in businesses))
        summary = {**dict(stats), "total": len(businesses), "models": {**dict(models.used), **{name + " (search)": count for name, count in web.used.items()}},
                   "google_search": bool(models.searchers) or bool(web.used) or bool(web.cache_hits), "searches_reused": web.cache_hits}
        if stop.is_set():
            summary["stopped"] = "Free Google searches used up for today"
        conn.execute("update public.enrichment_runs set status = 'completed', processed = %s, summary = %s, finished_at = now() where id = %s",
                     (done, Jsonb(summary), run_id))
    if stats["website"] or stats["unsure"]:
        conn.execute("select public.refresh_place_search()")
    log(f"Done: {summary}")
    researched = stats["website"] + stats["none"] + stats["unsure"]
    if researched or stop.is_set() or stats["no_search"]:
        telegram("🔎 Deep research finished: " + f"{researched} researched — {stats['website']} have a website, {stats['none']} no website found, "
                 f"{stats['unsure']} possible website (you decide)." + (f" {stats['no_search'] + stats['failed']} could not be researched." if stats["no_search"] + stats["failed"] else "")
                 + (" Today's free Google searches ran out; the rest continue automatically." if stop.is_set() else ""))
    return summary


async def diagnose() -> None:
    """Test each key without printing it: can it answer at all, and can it search Google? Prints Google's quota details.
    Each search service is tested with one search (uses one of its free searches)."""
    async with aiohttp.ClientSession() as session:
        web = WebSearch(session, None, log)
        for name in list(web.keys):
            web.disabled = {other: "testing one at a time" for other in web.keys if other != name}
            outcome = await web.search("Eiffel Tower official website", "US")
            log(f"Search service {name}: " + (f"working, {len(outcome['results'])} results, business panel: {outcome['panel'] or 'none'}"
                                              if outcome else "NOT working (see the message above)"))
        if not web.keys:
            log("No search service key (SERPER_API_KEY, SERPAPI_API_KEY, TAVILY_API_KEY) is set.")
        models = Models(session)
        await models.setup()
        for index, key in enumerate(models.gemini_keys, start=1):
            names = [model for k, model in models.plain if k == key]
            pick = next((m for m in names if "flash-lite" in m and "preview" not in m), None) or next((m for m in names if "flash" in m), names[0] if names else None)
            if not pick:
                log(f"Key {index}: no usable models")
                continue
            for label, tools in (("plain answer", None), ("Google search", [{"google_search": {}}])):
                body = {"contents": [{"role": "user", "parts": [{"text": "Find the official website of the Eiffel Tower. One line."}]}]}
                if tools:
                    body["tools"] = tools
                async with session.post(f"{GEMINI_API}/models/{pick}:generateContent", headers={"x-goog-api-key": key}, json=body,
                                        timeout=aiohttp.ClientTimeout(total=60)) as response:
                    text = await response.text()
                details = []
                try:
                    for item in (json.loads(text).get("error") or {}).get("details") or []:
                        for violation in item.get("violations") or []:
                            details.append(f"{violation.get('quotaMetric', '')} limit={violation.get('quotaValue', '?')} ({violation.get('quotaId', '')})")
                except ValueError:
                    pass
                searched = '"webSearchQueries"' in text
                log(f"Key {index} · {pick} · {label}: HTTP {response.status}" + (" · searched Google" if searched else "") +
                    (" · " + "; ".join(details[:3]) if details else ""))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--limit", type=int, default=300)
    parser.add_argument("--queued-only", action="store_true", help="only businesses you asked to research in the app")
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--diagnose", action="store_true", help="test each Gemini key (plain answer and Google search) and exit")
    args = parser.parse_args()
    if args.diagnose:
        asyncio.run(diagnose())
        return 0
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    import psycopg
    with psycopg.connect(database_url, autocommit=True) as conn:
        asyncio.run(run(conn, args.limit, args.queued_only, args.concurrency))
    return 0


if __name__ == "__main__":
    sys.exit(main())
