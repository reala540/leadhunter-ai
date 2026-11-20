"""Bulk website check for stored businesses (runs in GitHub Actions, not in the app).

For each business: fetch websites listed by the sources (OpenStreetMap, Overture), then try likely
domains built from the business name. Each page is scored against the business's name, phone,
street address and city with the same rules as lib/verify.ts. Only public IP addresses are
contacted, redirects are re-checked, robots.txt is honoured, and time and size are bounded.

Result statuses:
  owned          a page that belongs to the business was found
  exists         a website listed for the business responds but blocks automated checks
  broken         a listed website exists but is unreachable or parked, and no other site was found
  ambiguous      a page looks related but ownership is not confirmed
  no_site_found  nothing was found
"""
from __future__ import annotations

import asyncio
import html
import ipaddress
import json
import re
import socket
import unicodedata
import urllib.robotparser
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urljoin, urlparse

import aiohttp
import phonenumbers
from aiohttp.abc import AbstractResolver

HOSTED_SITE_DOMAINS = json.loads((Path(__file__).resolve().parent.parent / "data" / "hosted_site_domains.json").read_text())
THIRD_PARTY = tuple(json.loads((Path(__file__).resolve().parent.parent / "data" / "third_party_hosts.json").read_text()))
USER_AGENT = "LeadHunterBot/1.0 (business website verification; respects robots.txt)"
STOPWORDS = {"the", "and", "of", "ltd", "limited", "llc", "inc", "co", "company", "corp", "plc", "llp", "pty", "a", "an", "at", "on", "in", "by", "&"}
GENERIC = {"cafe", "restaurant", "shop"}
STREET_WORDS = {"street", "st", "road", "rd", "avenue", "ave", "lane", "ln", "drive", "dr", "boulevard", "blvd", "north", "south", "east", "west"}
PARKED = re.compile(r"(domain (name )?(is|may be) for sale|buy this domain|this domain is parked|parked (free|domain)|domain parking|hugedomains|"
                    r"sedoparking|sedo\.com|afternic|dan\.com/buy|is available for purchase|related searches|this web page is parked)", re.I)
# Responses that mean "a server is there but refuses or limits automated visitors".
BLOCKING_STATUSES = {401, 403, 405, 406, 409, 423, 429, 451, 503, 520, 521, 522, 523, 524, 525, 526}
TLDS = {"US": ["com", "net", "us"], "GB": ["co.uk", "com", "uk"], "CA": ["ca", "com"], "AU": ["com.au", "au", "com"]}


def is_hosted_site(host: str) -> bool:
    return any(host.lower().rstrip(".").endswith("." + domain) for domain in HOSTED_SITE_DOMAINS)


def is_third_party(host: str) -> bool:
    host = host.lower().removeprefix("www.").rstrip(".")
    return not is_hosted_site(host) and any(host == domain or host.endswith("." + domain) for domain in THIRD_PARTY)


def is_public(ip: str) -> bool:
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_global and not address.is_multicast


def name_tokens(name: str) -> list[str]:
    text = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower().replace("'", "").replace("’", "")
    return [token for token in re.split(r"[^a-z0-9]+", text) if len(token) > 1 and token not in STOPWORDS]


def slug_tokens(name: str) -> list[str]:
    # Unlike name_tokens, keep single letters: "Big C Vanity" lives at bigcvanity.com.
    text = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower().replace("'", "").replace("’", "")
    return [token for token in re.split(r"[^a-z0-9]+", text) if token and token not in STOPWORDS]


# Words too generic to identify a business on their own (used when shortening names to guess domains).
GENERIC_WORDS = {"cafe", "restaurant", "shop", "nails", "nail", "salon", "spa", "beauty", "hair", "studio", "bar", "grill", "city",
                 "lounge", "center", "centre", "store", "supply", "market", "services", "service", "group", "company", "medspa",
                 "barber", "barbers", "auto", "repair", "dental", "clinic", "texas", "austin", "houston", "dallas", "academy"}


def domain_candidates(name: str, country: str) -> list[str]:
    tokens = slug_tokens(name)
    distinctive = [t for t in tokens if t not in GENERIC] if len(tokens) > 1 else tokens
    slugs: list[str] = []
    options = ["".join(tokens), "".join(distinctive), "-".join(tokens)]
    if len(tokens) > 2:
        options.append("".join(tokens[:2]))  # "Brow Wow! A Threading Salon" -> browwow
    first = next((t for t in tokens if t not in GENERIC_WORDS), "")
    if len(first) >= 6:
        options.append(first)  # "Kalologie Medspa" -> kalologie
    for slug in options:
        if 4 <= len(slug) <= 50 and slug not in slugs:
            slugs.append(slug)
    tlds = TLDS.get(country, ["com"])
    # Most likely first: every slug on the main TLD, then the other TLDs.
    domains = ([f"{slug}.{tlds[0]}" for slug in slugs] + [f"{slug}.{tld}" for slug in slugs for tld in tlds[1:]])[:9]
    primary = "".join(tokens)
    if not 4 <= len(primary) <= 50:
        return domains
    hosted = [f"{primary}.{domain}" for domain, guess in HOSTED_SITE_DOMAINS.items() if guess]
    return domains[:1] + hosted + domains[1:]


def safe_url(value: str) -> str | None:
    try:
        url = urlparse(value.strip() if "://" in value else "https://" + value.strip())
    except ValueError:
        return None
    host = (url.hostname or "").lower().rstrip(".")
    if url.scheme not in ("http", "https") or url.username or url.password or "." not in host:
        return None
    if url.port not in (None, 80, 443) or re.fullmatch(r"[\d.]+|\[.*\]", host) or re.search(r"\.(localhost|local|internal|lan|home|arpa)$", host):
        return None
    return url._replace(fragment="").geturl()


@dataclass
class Page:
    url: str
    final_url: str
    status: int
    title: str = ""
    text: str = ""
    phones: set[str] = field(default_factory=set)
    parked: bool = False
    features: dict = field(default_factory=dict)


# Categories where customers expect to book online.
BOOKING_CATEGORIES = {"hairdresser", "barber", "beauty_salon", "dentist", "car_repair", "gym", "veterinary", "car_wash",
                      "photographer", "tailor", "restaurant"}


def page_features(body: str) -> dict:
    """What a page offers, read from the whole HTML (including data used by JavaScript-built pages), so a feature
    is only reported missing when it appears nowhere in the page."""
    lower = body.lower()
    return {
        "mobile_layout": bool(re.search(r"<meta[^>]+name=[\"']viewport[\"']", body, re.I)),
        "tap_to_call": "tel:" in lower,
        "online_booking": bool(re.search(r"\b(book(ing)?|appointment|schedule|reserv(e|ation)|squareup\.com/appointments|calendly|vagaro|booksy|"
                                         r"opentable|resy|fresha|styleseat|setmore|acuity)\b", lower)),
        "services_listed": bool(re.search(r"\b(services?|menu|prices?|pricing|treatments?|packages?)\b|\$\s?\d", lower)),
        "hours_shown": bool(re.search(r"\b(hours|open(ing)? times|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?)\b", lower)),
        "readable": len(body) > 2_000,
    }


def site_improvements(page: Page, category: str | None) -> list[str]:
    """Specific, checkable improvements for a confirmed site built on a free website builder."""
    features = page.features
    if not features.get("readable"):
        return []  # too little to judge: never pitch on a guess
    found = []
    if not features["mobile_layout"]:
        found.append("The site isn't set up for phones (no mobile layout).")
    if not features["tap_to_call"]:
        found.append("There's no tap-to-call button for visitors on a phone.")
    if (category or "") in BOOKING_CATEGORIES and not features["online_booking"]:
        found.append("Customers can't book an appointment online.")
    if not features["services_listed"]:
        found.append("Services and prices aren't listed.")
    if not features["hours_shown"]:
        found.append("Opening hours aren't shown.")
    return found


def extract(final_url: str, status: int, body: str, country: str) -> Page:
    body = body[:600_000]
    title = html.unescape(re.sub(r"\s+", " ", (re.search(r"<title[^>]*>([\s\S]*?)</title>", body, re.I) or [None, ""])[1])).strip()[:300]
    site = re.search(r"<meta[^>]+property=[\"']og:site_name[\"'][^>]*content=[\"']([^\"']*)", body, re.I)
    if site:
        title += " " + html.unescape(site.group(1))
    text = re.sub(r"<(script|style|noscript|svg|template)[\s\S]*?</\1>", " ", body, flags=re.I)
    text = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text))).strip()[:60_000]
    host = urlparse(final_url).hostname or ""
    if (host.endswith(".square.site")
            and re.search(r"""<meta[^>]*name=["']generator["'][^>]*content=["']Square Online["']""", body, re.I)
            and '"subdomain":' + json.dumps(host) in body):
        copy = []
        for match in re.finditer(r'"insert"\s*:\s*("(?:[^"\\]|\\.)*")', body):
            try:
                copy.append(json.loads(match[1]))
            except ValueError:
                continue
            if len(copy) == 200:
                break
        text = (text + " " + " ".join(copy))[:60_000]
    phones: set[str] = set()
    region = country if country in TLDS else "US"
    for href in re.findall(r"href\s*=\s*[\"']tel:([^\"']+)", body, re.I):
        try:
            number = phonenumbers.parse(href, region)
            if phonenumbers.is_valid_number(number):
                phones.add(phonenumbers.format_number(number, phonenumbers.PhoneNumberFormat.E164))
        except phonenumbers.NumberParseException:
            pass
    for match in phonenumbers.PhoneNumberMatcher(text[:30_000], region):
        if len(phones) >= 10:
            break
        phones.add(phonenumbers.format_number(match.number, phonenumbers.PhoneNumberFormat.E164))
    parked = bool(PARKED.search(title + " " + text[:5000])) or (len(text) < 400 and bool(re.search(r"for sale|coming soon|under construction", text, re.I)))
    return Page(url=final_url, final_url=final_url, status=status, title=title, text=text, phones=phones, parked=parked,
                features=page_features(body))


def e164(phone: str | None, country: str) -> str | None:
    if not phone:
        return None
    try:
        number = phonenumbers.parse(phone, country if country in TLDS else "US")
        return phonenumbers.format_number(number, phonenumbers.PhoneNumberFormat.E164) if phonenumbers.is_valid_number(number) else None
    except phonenumbers.NumberParseException:
        return None


def assess(business: dict, page: Page) -> tuple[str, int, list[str]]:
    """Return (verdict, score, reasons) with the same thresholds as lib/verify.ts assessOwnership."""
    if page.parked:
        return "parked", 0, ["The page looks like a parked or for-sale domain."]
    host = (urlparse(page.final_url).hostname or "").removeprefix("www.")
    tokens = name_tokens(business["name"])
    norm = lambda value: unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode().lower().replace("'", "").replace("’", "")
    heading, body = norm(page.title), norm(page.text[:20_000])
    share = lambda haystack: (sum(1 for t in tokens if re.search(rf"\b{re.escape(t)}\b", haystack)) / len(tokens)) if tokens else 0
    slug = "".join(tokens)
    phones = {p for p in (e164(x, business.get("country", "US")) for x in [business.get("phone"), *(business.get("phones") or [])]) if p}
    email = (business.get("email") or "").strip().lower()
    signals = {
        "email": bool(email) and bool(re.search(r"(?<![a-z0-9._%+-])" + re.escape(email) + r"(?![a-z0-9.-])", page.text.lower())),
        "phone": bool(phones & page.phones),
        "address": False,
        "name_in_title": share(heading) >= 0.67,
        "name_in_text": share(body) >= 0.67,
        "domain_matches_name": len(slug) >= 4 and (slug in re.sub(r"[^a-z0-9]", "", host)
                                                    or (len(tokens) > 1 and all(t in host for t in tokens if len(t) > 2))),
        "city": bool(business.get("city")) and bool(re.search(rf"\b{re.escape(norm(business['city']))}\b", body)),
    }
    match = re.match(r"^(\d+[a-z]?)\s+(.+)$", (business.get("address") or "").strip(), re.I)
    if match:
        street = next((t for t in name_tokens(match.group(2)) if t not in STREET_WORDS), None)
        if street:
            signals["address"] = bool(re.search(rf"\b{re.escape(match.group(1).lower())}\b[^.]{{0,40}}\b{re.escape(street)}", body))
    reasons, score = [], 0
    for key, points, reason in (("phone", 3, "The listed telephone number appears on the site."),
                                ("address", 3, "The listed street address appears on the site."),
                                ("email", 2, "The listed email address appears on the site.")):
        if signals[key]:
            score += points
            reasons.append(reason)
    if signals["name_in_title"]:
        score += 2
        reasons.append("The business name appears in the page title.")
    elif signals["name_in_text"]:
        score += 1
        reasons.append("The business name appears in the page text.")
    if signals["domain_matches_name"]:
        score += 1
        reasons.append("The domain contains the business name.")
    if signals["city"]:
        score += 1
        reasons.append(f"The page mentions {business['city']}.")
    # A matching phone or address alone can come from a shopping-centre or directory page that lists
    # neighbouring businesses, so ownership also needs the business's name in the title, text or domain.
    named = signals["name_in_title"] or signals["name_in_text"] or signals["domain_matches_name"]
    hard = (signals["phone"] or signals["address"] or signals["email"]) and named
    strong_name = not is_hosted_site(host) and signals["name_in_title"] and signals["city"] and signals["domain_matches_name"]
    verdict = "owned" if (hard and score >= 4) or strong_name else \
        "ambiguous" if score >= 2 else "unrelated"
    return verdict, score, reasons or ["No matching name, telephone, address or city was found."]


class PublicResolver(AbstractResolver):
    """Resolve hosts and refuse any that map to private, loopback, link-local or reserved addresses."""

    def __init__(self, allow_private: bool = False):
        self.allow_private = allow_private
        self.loop = asyncio.get_event_loop()

    async def resolve(self, host, port=0, family=socket.AF_UNSPEC):
        infos = await self.loop.getaddrinfo(host, port, type=socket.SOCK_STREAM, family=family)
        results = [{"hostname": host, "host": info[4][0], "port": port, "family": info[0], "proto": info[2], "flags": socket.AI_NUMERICHOST}
                   for info in infos]
        if not results or (not self.allow_private and any(not is_public(item["host"]) for item in results)):
            raise OSError(f"Blocked non-public address for {host}")
        return results

    async def close(self):
        return None


class Checker:
    def __init__(self, concurrency: int = 40, timeout: float = 8.0, allow_private: bool = False):
        # Requests in flight, and businesses being checked at once. A business's time limit starts only when its
        # check starts, so waiting in the queue never turns into a timeout.
        self.semaphore = asyncio.Semaphore(concurrency * 3)
        self.business_slots = asyncio.Semaphore(concurrency)
        self.host_locks: dict[str, asyncio.Lock] = {}
        self.robots: dict[str, urllib.robotparser.RobotFileParser | None] = {}
        self.timeout = aiohttp.ClientTimeout(total=timeout, connect=5)
        self.allow_private = allow_private
        self.session: aiohttp.ClientSession | None = None

    async def __aenter__(self):
        connector = aiohttp.TCPConnector(resolver=PublicResolver(self.allow_private), limit=200, limit_per_host=2, ttl_dns_cache=300)
        self.session = aiohttp.ClientSession(connector=connector, max_line_size=32_768, max_field_size=32_768,
                                             headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,text/plain;q=0.8"})
        return self

    async def __aexit__(self, *exc):
        await self.session.close()

    async def resolves(self, host: str) -> bool:
        try:
            infos = await asyncio.get_event_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            return bool(infos) and (self.allow_private or all(is_public(info[4][0]) for info in infos))
        except OSError:
            return False

    async def _raw(self, url: str, max_bytes: int) -> tuple[str, int, str, str]:
        current = url
        for _ in range(5):
            host = (urlparse(current).hostname or "").strip("[]")
            # aiohttp does not consult the resolver for IP-literal hosts, so check those directly.
            if not self.allow_private and re.fullmatch(r"[\d.]+|[0-9a-fA-F:]+", host) and not is_public(host):
                raise PermissionError(f"Blocked non-public address for {host}")
            async with self.session.get(current, allow_redirects=False, timeout=self.timeout) as response:
                if response.status in (301, 302, 303, 307, 308):
                    nxt = safe_url(urljoin(current, response.headers.get("Location", "")))
                    if not nxt:
                        raise ValueError("Unsafe redirect")
                    current = nxt
                    continue
                content_type = response.headers.get("Content-Type", "")
                body = b""
                if re.search(r"text/|html|xml", content_type, re.I) or not content_type:
                    async for chunk in response.content.iter_chunked(65_536):
                        body += chunk
                        if len(body) >= max_bytes:
                            break
                return current, response.status, content_type, body[:max_bytes].decode("utf-8", "replace")
        raise ValueError("Too many redirects")

    async def allowed(self, url: str) -> bool:
        parsed = urlparse(url)
        origin = f"{parsed.scheme}://{parsed.netloc}"
        if origin not in self.robots:
            parser = None
            try:
                _, status, content_type, body = await self._raw(origin + "/robots.txt", 64_000)
                if status < 400 and "html" not in content_type.lower():
                    parser = urllib.robotparser.RobotFileParser()
                    parser.parse(body.splitlines())
            except Exception:  # noqa: BLE001 - unreachable robots.txt means no restrictions
                parser = None
            self.robots[origin] = parser
        parser = self.robots[origin]
        return parser is None or parser.can_fetch("LeadHunterBot", url)

    async def fetch(self, url: str, country: str) -> Page:
        safe = safe_url(url)
        if not safe:
            raise ValueError("Unsafe or invalid URL")
        host = urlparse(safe).hostname or ""
        lock = self.host_locks.setdefault(host, asyncio.Lock())
        async with lock, self.semaphore:  # wait for the host before taking a request slot
            if not await self.allowed(safe):
                raise PermissionError("Blocked by robots.txt")
            final, status, _, body = await self._raw(safe, 512_000)
        page = extract(final, status, body, country)
        page.url = safe
        return page

    async def check(self, business: dict, deadline: float = 45.0) -> dict:
        async with self.business_slots:
            try:
                return await asyncio.wait_for(self._check(business), deadline)
            except asyncio.TimeoutError:
                # Not a finding: the business is checked again automatically.
                return {"status": "incomplete", "url": None, "reason": "The check did not finish in time; it will be retried automatically.",
                        "signals": {"timeout": True}, "improvements": []}

    async def _check(self, business: dict) -> dict:
        country = business.get("country", "US")
        tried: set[str] = set()
        notes: list[dict] = []
        hosted_profiles = [u for u in business.get("overture_socials") or []
                           if is_hosted_site(urlparse(safe_url(u) or "").hostname or "")]
        listed = list(dict.fromkeys(u for u in [business.get("website"), *(business.get("overture_websites") or []),
                                                *hosted_profiles] if u))
        listed_ok = [u for u in listed if safe_url(u) and not is_third_party(urlparse(safe_url(u)).hostname or "")]

        async def inspect(url: str, method: str):
            candidate = urlparse(safe_url(url) or "")
            host = (candidate.hostname or "").removeprefix("www.")
            key = host + (candidate.path or "/") if is_hosted_site(host) else host
            if not host or key in tried:
                return None
            tried.add(key)
            try:
                page = await self.fetch(url, country)
                if page.status in (404, 410) and urlparse(page.url).path not in ("", "/"):
                    root = urlparse(page.url)._replace(path="/", query="").geturl()
                    page = await self.fetch(root, country)  # the deep link is gone; is the website itself alive?
            except PermissionError as error:
                if method == "listed" and "robots" in str(error):
                    notes.append({"url": url, "method": method, "verdict": "exists", "reason": "The listed website exists but its robots.txt asks bots not to read it."})
                    return "exists"
                notes.append({"url": url, "method": method, "verdict": "unreachable", "reason": str(error)[:120]})
                return "unreachable"
            except Exception as error:  # noqa: BLE001
                notes.append({"url": url, "method": method, "verdict": "unreachable", "reason": str(error)[:120]})
                return "unreachable"
            if page.status in BLOCKING_STATUSES and method == "listed":
                notes.append({"url": page.final_url, "method": method, "verdict": "exists",
                              "reason": f"The listed website responds (HTTP {page.status}) but blocks automated checks, so it exists."})
                return "exists"
            if page.status >= 400:
                notes.append({"url": page.final_url, "method": method, "verdict": "unreachable", "reason": f"HTTP {page.status}"})
                return "unreachable"
            if is_third_party(urlparse(page.final_url).hostname or ""):
                notes.append({"url": page.final_url, "method": method, "verdict": "third_party",
                              "reason": "The address redirects to a third-party profile or directory."})
                return "third_party"
            verdict, score, reasons = assess(business, page)
            # A site the sources list for this business, that loads and names it, is accepted as its website.
            if (method == "listed" and verdict == "ambiguous"
                    and not is_hosted_site(urlparse(page.final_url).hostname or "")
                    and assess_name_only(business, page)):
                verdict = "owned"
                reasons.append("The source lists this website and the page names the business.")
            note = {"url": page.final_url, "method": method, "verdict": verdict, "score": score, "reason": " ".join(reasons)}
            if verdict == "owned" and is_hosted_site(urlparse(page.final_url).hostname or ""):
                note["improvements"] = site_improvements(page, business.get("category"))
            notes.append(note)
            return verdict

        for url in listed_ok:
            outcome = await inspect(url, "listed")
            if outcome == "owned":
                return result("owned", notes)
        if any(note["verdict"] == "exists" for note in notes):
            return result("exists", notes)
        for domain in domain_candidates(business["name"], country):
            if await self.resolves(domain) and await inspect("https://" + domain + "/", "domain_guess") == "owned":
                return result("owned", notes)
        if any(note["verdict"] == "ambiguous" for note in notes):
            return result("ambiguous", notes)
        listed_notes = [note for note in notes if note["method"] == "listed"]
        if listed_notes and all(note["verdict"] in ("unreachable", "parked") for note in listed_notes):
            return result("broken", notes)
        return result("no_site_found", notes)


def assess_name_only(business: dict, page: Page) -> bool:
    tokens = name_tokens(business["name"])
    haystack = unicodedata.normalize("NFKD", page.title + " " + page.text[:5000]).encode("ascii", "ignore").decode().lower()
    return bool(tokens) and sum(1 for t in tokens if re.search(rf"\b{re.escape(t)}\b", haystack)) / len(tokens) >= 0.67


def result(status: str, notes: list[dict]) -> dict:
    owned = next((note for note in notes if note["verdict"] in ("owned", "exists")), None)
    focus = owned or next((note for note in notes if note["verdict"] == "ambiguous"), None) or (notes[0] if notes else None)
    summary = {
        "owned": "Found the business's own website.",
        "exists": "The listed website exists but blocks automated checks.",
        "ambiguous": "Found a possibly related website; ownership is not confirmed.",
        "broken": "The listed website is unreachable or parked, and no other website was found.",
        "no_site_found": f"No website found after checking {len(notes)} candidate address{'es' if len(notes) != 1 else ''}." if notes
                         else "No listed website and no likely domain resolved.",
    }[status]
    improvements = (owned or {}).get("improvements", []) if status == "owned" else []
    return {"status": status, "url": focus["url"] if focus and status in ("owned", "exists", "ambiguous", "broken") else None,
            "reason": (summary + " " + (focus.get("reason", "") if focus else "")).strip()[:1000], "signals": {"checks": notes[:8]},
            "improvements": improvements}
