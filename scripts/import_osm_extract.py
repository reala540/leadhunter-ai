#!/usr/bin/env python3
"""Import a regional OpenStreetMap extract (Geofabrik) into LeadHunter's stored discovery dataset.

Pipeline: download + checksum -> osmium tags-filter (business categories + admin boundaries) ->
osmium export (GeoJSON sequence) -> keep businesses inside the region boundary, assign county and
city from OSM boundaries -> match Overture Maps Places and add Overture businesses OpenStreetMap lacks ->
keep only possible prospects (no website of their own, open, not a chain) -> save every one to the catalogue
database (Neon, scripts/catalogue.py) -> load those with an email address into Supabase in one
transaction and activate only if the load is complete. A failed or suspiciously small load leaves the
previous active dataset untouched.

Usage:
  DATABASE_URL=... python scripts/import_osm_extract.py --region us-texas
  python scripts/import_osm_extract.py --region us-texas --dry-run           # no database writes
  python scripts/import_osm_extract.py --region us-texas --input file.osm.pbf --dry-run
  DATABASE_URL=... python scripts/import_osm_extract.py --due 3        # regions due for a refresh
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import re
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path
from urllib.parse import urlparse

import catalogue
from shapely import STRtree
from shapely.geometry import Point, shape

ROOT = Path(__file__).resolve().parent.parent
CATEGORIES: dict[str, list[str]] = json.loads((ROOT / "data" / "categories.json").read_text())

# Every US state (and DC), plus the other markets. Each maps to one Geofabrik extract and one subdivision.
US_STATES = {"alabama": ("Alabama", "AL"), "alaska": ("Alaska", "AK"), "arizona": ("Arizona", "AZ"), "arkansas": ("Arkansas", "AR"), "california": ("California", "CA"), "colorado": ("Colorado", "CO"), "connecticut": ("Connecticut", "CT"), "delaware": ("Delaware", "DE"), "district-of-columbia": ("District of Columbia", "DC"), "florida": ("Florida", "FL"), "georgia": ("Georgia", "GA"), "hawaii": ("Hawaii", "HI"), "idaho": ("Idaho", "ID"), "illinois": ("Illinois", "IL"), "indiana": ("Indiana", "IN"), "iowa": ("Iowa", "IA"), "kansas": ("Kansas", "KS"), "kentucky": ("Kentucky", "KY"), "louisiana": ("Louisiana", "LA"), "maine": ("Maine", "ME"), "maryland": ("Maryland", "MD"), "massachusetts": ("Massachusetts", "MA"), "michigan": ("Michigan", "MI"), "minnesota": ("Minnesota", "MN"), "mississippi": ("Mississippi", "MS"), "missouri": ("Missouri", "MO"), "montana": ("Montana", "MT"), "nebraska": ("Nebraska", "NE"), "nevada": ("Nevada", "NV"), "new-hampshire": ("New Hampshire", "NH"), "new-jersey": ("New Jersey", "NJ"), "new-mexico": ("New Mexico", "NM"), "new-york": ("New York", "NY"), "north-carolina": ("North Carolina", "NC"), "north-dakota": ("North Dakota", "ND"), "ohio": ("Ohio", "OH"), "oklahoma": ("Oklahoma", "OK"), "oregon": ("Oregon", "OR"), "pennsylvania": ("Pennsylvania", "PA"), "rhode-island": ("Rhode Island", "RI"), "south-carolina": ("South Carolina", "SC"), "south-dakota": ("South Dakota", "SD"), "tennessee": ("Tennessee", "TN"), "texas": ("Texas", "TX"), "utah": ("Utah", "UT"), "vermont": ("Vermont", "VT"), "virginia": ("Virginia", "VA"), "washington": ("Washington", "WA"), "west-virginia": ("West Virginia", "WV"), "wisconsin": ("Wisconsin", "WI"), "wyoming": ("Wyoming", "WY")}
REGIONS = {
    **{f"us-{slug}": {"name": name, "country": "US", "subdivision_code": f"US-{code}",
                      "url": f"https://download.geofabrik.de/north-america/us/{slug}-latest.osm.pbf"}
       for slug, (name, code) in US_STATES.items()},
    "gb-wales": {"name": "Wales", "country": "GB", "subdivision_code": "GB-WLS",
                 "url": "https://download.geofabrik.de/europe/united-kingdom/wales-latest.osm.pbf"},
    "gb-england": {"name": "England", "country": "GB", "subdivision_code": "GB-ENG",
                   "url": "https://download.geofabrik.de/europe/united-kingdom/england-latest.osm.pbf"},
    "ca-ontario": {"name": "Ontario", "country": "CA", "subdivision_code": "CA-ON",
                   "url": "https://download.geofabrik.de/north-america/canada/ontario-latest.osm.pbf"},
    "au-new-south-wales": {"name": "New South Wales", "country": "AU", "subdivision_code": "AU-NSW",
                           "url": "https://download.geofabrik.de/australia-oceania/australia-latest.osm.pbf"},
}
# Regions refreshed automatically, oldest first (England is too large for the free tier; import it by hand).
ROTATION = [key for key in REGIONS if key != "gb-england"]
# Admin levels used for county-like and city-like boundaries in each country.
LEVELS = {"US": {"county": "6", "city": "8"}, "GB": {"county": "6", "city": "8"},
          "CA": {"county": "6", "city": "8"}, "AU": {"county": "6", "city": "7"}}
THIRD_PARTY = ("facebook.com", "instagram.com", "linkedin.com", "linktr.ee", "yelp.com", "tiktok.com")
LICENSE = "Open Database License (ODbL) 1.0"
ATTRIBUTION = "© OpenStreetMap contributors, via Geofabrik extract"
OVERTURE_LICENSE = "; Overture Maps Places: CDLA-Permissive-2.0 / Apache-2.0 / CC0"
OVERTURE_ATTRIBUTION = "; © Overture Maps Foundation"


def log(message: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {message}", flush=True)


def download(url: str, target: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "LeadHunterAI-importer/1.0"})
    with urllib.request.urlopen(request, timeout=120) as response, open(target, "wb") as out:
        expected_size = int(response.headers.get("Content-Length") or 0)
        while chunk := response.read(1 << 20):
            out.write(chunk)
    if expected_size and target.stat().st_size != expected_size:
        raise RuntimeError("Downloaded extract is incomplete")
    expected = None
    try:
        with urllib.request.urlopen(urllib.request.Request(url + ".md5", headers=request.headers), timeout=60) as response:
            expected = response.read().decode().split()[0]
    except urllib.error.HTTPError as error:
        # Geofabrik sometimes serves the extract without its checksum file; read the whole file instead.
        log(f"Checksum file unavailable ({error.code}); verifying the extract by reading it completely")
        subprocess.run(["osmium", "fileinfo", "-e", "-j", str(target)], check=True, capture_output=True)
        return
    digest = hashlib.md5()
    with open(target, "rb") as handle:
        while chunk := handle.read(1 << 20):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise RuntimeError("Checksum mismatch for downloaded extract")


GEOFABRIK_INDEX = "https://download.geofabrik.de/index-v1-nogeom.json"


def indexed_url(region_key: str, region: dict, fetch=urllib.request.urlopen) -> str | None:
    """The region's current .osm.pbf address from Geofabrik's official index, so a change in their folder
    layout does not break imports. Matched by the last part of the configured address (e.g. "colorado")."""
    slug = region["url"].rstrip("/").split("/")[-1].removesuffix("-latest.osm.pbf")
    try:
        with fetch(urllib.request.Request(GEOFABRIK_INDEX, headers={"User-Agent": "LeadHunterAI-importer/1.0"}), timeout=60) as response:
            index = json.loads(response.read())
    except (urllib.error.URLError, TimeoutError, ValueError) as error:
        log(f"Could not read the Geofabrik index: {error}")
        return None
    parent = "us" if region["country"] == "US" else None
    best = None
    for feature in index.get("features", []):
        props = feature.get("properties", {})
        ident = str(props.get("id", ""))
        pbf = (props.get("urls") or {}).get("pbf")
        if not pbf or (ident != slug and ident.split("/")[-1] != slug):
            continue
        if parent and props.get("parent") not in (parent, "us", "north-america") and not ident.startswith(parent + "/"):
            continue
        best = pbf
        if props.get("parent") == parent or ident.startswith(parent or "~"):
            break
    return best


def mirror_url(url: str) -> str:
    """The same extract on the OpenStreetMap France mirror (download.openstreetmap.fr/extracts/...)."""
    return url.replace("https://download.geofabrik.de/", "https://download.openstreetmap.fr/extracts/")


def clip_polygon(region: dict):
    """The Geofabrik .poly file that defines the extract's area (outer rings; '!' sections are holes)."""
    url = region["url"].replace("-latest.osm.pbf", ".poly")
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "LeadHunterAI-importer/1.0"}), timeout=60) as response:
            lines = response.read().decode().splitlines()
    except (urllib.error.URLError, TimeoutError) as error:
        log(f"Could not read {url}: {error}")
        return None
    return parse_poly(lines)


def parse_poly(lines: list[str]):
    from shapely.geometry import MultiPolygon, Polygon

    outers, holes, ring, name = [], [], [], None
    for line in lines[1:]:
        text = line.strip()
        if not text:
            continue
        if name is None:
            name, ring = text, []
        elif text == "END":
            if len(ring) >= 3:
                (holes if name.startswith("!") else outers).append(Polygon(ring))
            name = None
        else:
            lon, lat = text.split()[:2]
            ring.append((float(lon), float(lat)))
    if not outers:
        return None
    shape_ = MultiPolygon(outers).buffer(0)
    for hole in holes:
        shape_ = shape_.difference(hole)
    return shape_


def source_timestamp(pbf: Path) -> str | None:
    result = subprocess.run(["osmium", "fileinfo", "-g", "header.option.osmosis_replication_timestamp", str(pbf)],
                            capture_output=True, text=True)
    value = result.stdout.strip()
    return value or None


def filter_and_export(pbf: Path, work: Path) -> Path:
    by_key: dict[str, set[str]] = {}
    for key, value in CATEGORIES.values():
        by_key.setdefault(key, set()).add(value)
    expressions = [f"nwr/{key}={','.join(sorted(values))}" for key, values in sorted(by_key.items())]
    filtered = work / "filtered.osm.pbf"
    subprocess.run(["osmium", "tags-filter", str(pbf), *expressions, "r/boundary=administrative",
                    "-o", str(filtered), "--overwrite"], check=True)
    exported = work / "features.geojsonseq"
    subprocess.run(["osmium", "export", str(filtered), "-f", "geojsonseq", "-a", "type,id",
                    "-o", str(exported), "--overwrite"], check=True)
    return exported


def website_status(website: str | None) -> tuple[str | None, str]:
    if not website:
        return None, "unknown"
    value = website.strip()
    if "://" not in value:
        value = "https://" + value
    try:
        parsed = urlparse(value)
    except ValueError:
        return None, "unknown"
    host = (parsed.hostname or "").lower().rstrip(".")
    if parsed.scheme not in ("http", "https") or "." not in host or parsed.username or parsed.password:
        return None, "unknown"
    social = any(host == domain or host.endswith("." + domain) for domain in THIRD_PARTY)
    return value[:2048], "third_party_only" if social else "website_candidate"


def identity_for(source_url: str, provider: str = "osm") -> str:
    # Must match lib/discovery.ts: sha256(JSON.stringify(["osm", sourceUrl])) or sha256(JSON.stringify(["overture", id])).
    return hashlib.sha256(json.dumps([provider, source_url], separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


OVERTURE_FIELDS = ["overture_id", "overture_name", "overture_match", "overture_websites", "overture_socials", "overture_phones",
                   "overture_emails", "overture_sources", "overture_status", "overture_checked_at"]


def overture_step(region: dict, release: str, limit: int, stats: Counter, loader=None):
    """Return an add_extra callback for build_places: it matches the OpenStreetMap businesses to Overture Maps Places
    (recording websites, social profiles, phones, emails and closures) and returns Overture businesses that
    OpenStreetMap lacks and that could need a website."""
    import overture_match as om

    def run(places: list[dict]) -> list[dict]:
        lats = [p["lat"] for p in places] or [0.0]
        lons = [p["lon"] for p in places] or [0.0]
        bbox = (min(lons) - 0.05, min(lats) - 0.05, max(lons) + 0.05, max(lats) + 0.05)
        started = time.time()
        rows = list((loader or om.load_overture)(release, bbox, region["country"], region["subdivision_code"]))
        log(f"Loaded {len(rows)} Overture places in {time.time() - started:.0f}s")
        index = om.build_index(rows)
        now = dt.datetime.now(dt.timezone.utc).isoformat()
        matched: set[str] = set()
        phones: set[str] = set()
        for place in places:
            place.update({field: None for field in OVERTURE_FIELDS})
            place["overture_checked_at"] = now
            match = om.match_place(place, index)
            if om.phone_digits(place.get("phone")):
                phones.add(om.phone_digits(place.get("phone")))
            if not match:
                stats["overture_unmatched"] += 1
                continue
            stats["overture_matched"] += 1
            matched.add(match["overture_id"])
            phones.update(d for d in (om.phone_digits(x) for x in match["overture_phones"]) if d)
            place.update({field: match[field] for field in OVERTURE_FIELDS if field in match})
            place["details"] = with_details(place.get("details"), {"overture_category": match.get("overture_category")})
        return [overture_place(row, region, now) for row in
                om.discover(rows, matched, phones, region["country"], region["subdivision_code"], limit=limit, allow_builder_sites=True)]
    return run


HOSTED_SITE_DOMAINS = tuple(json.loads((ROOT / "data" / "hosted_site_domains.json").read_text()))


def is_builder_site(url: str) -> bool:
    """A site on a free website builder (Square Online, Wix, WordPress.com...): kept, because the nightly check
    decides whether it is a website-upgrade lead."""
    host = (urlparse(url if "://" in url else "https://" + url).hostname or "").lower().rstrip(".")
    return any(host.endswith("." + domain) for domain in HOSTED_SITE_DOMAINS)


def overture_place(row: dict, region: dict, now: str) -> dict:
    """A business found only in Overture Maps, as a catalogue record."""
    social = row["socials"][0] if row["socials"] else None
    return {
        "source": "overture", "source_id": row["id"], "source_url": f"https://explore.overturemaps.org/#17/{row['lat']:.5f}/{row['lon']:.5f}",
        "identity": identity_for(row["id"], "overture"), "name": row["name"].strip()[:300], "category": row["app_category"],
        "country": region["country"], "subdivision_code": region["subdivision_code"], "subdivision_name": region["name"],
        "address": (row.get("address") or "")[:500], "phone": (row["clean_phones"] or [None])[0],
        "email": (row["clean_emails"] or [None])[0], "website": social[:2048] if social else None,
        "website_status": "third_party_only" if social else "unknown",
        "lat": round(row["lat"], 6), "lon": round(row["lon"], 6), "observed_at": now,
        "overture_id": row["id"], "overture_name": row["name"], "overture_match": "source", "overture_websites": row.get("builder_sites") or [],
        "overture_socials": row["socials"], "overture_phones": row["clean_phones"], "overture_emails": row["clean_emails"],
        "overture_sources": sorted({s for s in (row.get("sources") or []) if s}), "overture_status": row.get("operating_status"),
        "overture_checked_at": now, "details": with_details(None, {"overture_category": row.get("category")}),
    }


def overture_only_places(region: dict, release: str, limit: int, stats: Counter, loader=None, areas_loader=None) -> list[dict]:
    """Backup when no OpenStreetMap extract can be downloaded: the region's businesses from Overture Maps alone,
    placed in counties and cities using Overture's own boundaries."""
    import overture_match as om
    from shapely.ops import unary_union

    areas = (areas_loader or om.load_division_areas)(release, region["country"], region["subdivision_code"])
    regions = [geometry for subtype, _, _, geometry in areas if subtype == "region"]
    if not regions:
        raise RuntimeError(f"Overture has no boundary for {region['name']}")
    region_shape = unary_union(regions)
    trees = {}
    for kind in ("county", "locality"):
        items = [(geometry, area_id, name) for subtype, area_id, name, geometry in areas if subtype == kind]
        trees[kind] = (STRtree([item[0] for item in items]), items)

    def containing(kind: str, point):
        tree, items = trees[kind]
        hits = tree.query(point, predicate="within") if items else []
        return min((items[i] for i in hits), key=lambda item: item[0].area) if len(hits) else None

    started = time.time()
    rows = list((loader or om.load_overture)(release, region_shape.bounds, region["country"], region["subdivision_code"]))
    log(f"Loaded {len(rows)} Overture places and {len(areas)} boundaries in {time.time() - started:.0f}s")
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    places = []
    for row in om.discover(rows, set(), set(), region["country"], region["subdivision_code"], limit=limit, allow_builder_sites=True):
        point = Point(row["lon"], row["lat"])
        if not region_shape.covers(point):
            stats["outside_region"] += 1
            continue
        place = overture_place(row, region, now)
        county, city = containing("county", point), containing("locality", point)
        if not city and county and not re.search(r"\b(county|parish|borough|census area|municipality)\b", county[2], re.I):
            city = county  # a consolidated city-county such as Denver or San Francisco
        place.update({"county_name": county[2] if county else None, "city_id": f"ovt:{city[1]}" if city else None,
                      "city_name": city[2] if city else None})
        places.append(place)
    stats["places"] = len(places)
    stats["overture_added"] = len(places)
    stats["overture_only"] = 1
    return places


def possible_prospects(places: list[dict], stats: Counter, chain_size: int = 5) -> list[dict]:
    """Keep only businesses that could need a website: drop listed websites of their own, closures and chains."""
    from overture_match import normalize_name

    def chain_key(name: str) -> str:  # "Quick Lube #12" and "Quick Lube 7" are the same chain
        return " ".join(token for token in normalize_name(name).split() if not token.isdigit())

    names = Counter(chain_key(place["name"]) for place in places)
    kept = []
    for place in places:
        own_sites = ([place["website"]] if place["website_status"] == "website_candidate" and place.get("website") else []) + \
            list(place.get("overture_websites") or [])
        if own_sites and not all(is_builder_site(url) for url in own_sites):
            stats["dropped_has_website"] += 1
        elif place.get("overture_status") == "permanently_closed":
            stats["dropped_closed"] += 1
        elif names[chain_key(place["name"])] >= chain_size:
            stats["dropped_chain"] += 1
        else:
            kept.append(place)
    stats["kept"] = len(kept)
    return kept


def category_for(tags: dict) -> str | None:
    for name, (key, value) in CATEGORIES.items():
        if name == "barber":
            continue  # same tag as hairdresser
        if tags.get(key) == value:
            return name
    return None


YES = {"yes", "only", "designated"}


def osm_details(props: dict) -> dict | None:
    """What the map records about the business beyond its contacts, used to make emails specific: the cuisine, the
    precise kind of shop or trade, and whether it offers takeaway, delivery, outdoor seating or a drive-through, and
    whether it lists opening hours. Only what is tagged; nothing is guessed."""
    details: dict = {}
    cuisine = [part.strip().lower().replace(" ", "_") for part in (props.get("cuisine") or "").split(";") if part.strip()]
    if cuisine:
        details["cuisine"] = cuisine[:3]
    for key in ("shop", "craft", "beauty"):
        value = (props.get(key) or "").strip().lower()
        if value and value not in YES and ";" not in value and len(value) <= 40:
            details[key] = value
    for key, name in (("takeaway", "takeaway"), ("delivery", "delivery"), ("outdoor_seating", "outdoor_seating"),
                      ("drive_through", "drive_through")):
        if (props.get(key) or "").strip().lower() in YES:
            details[name] = True
    if (props.get("opening_hours") or "").strip():
        details["hours"] = True
    return details or None


def with_details(existing: str | None, extra: dict) -> str | None:
    """Adds to a business's stored details (kept as JSON text so it loads straight into the jsonb column)."""
    merged = {**(json.loads(existing) if existing else {}), **{key: value for key, value in extra.items() if value}}
    return json.dumps(merged, sort_keys=True) if merged else None


def build_places(features: Path, region: dict, observed_at: str, add_extra=None) -> tuple[list[dict], Counter]:
    """OpenStreetMap businesses inside the region. add_extra(places) may return further businesses (with lat/lon)
    that are placed in the same counties and cities."""
    levels = LEVELS[region["country"]]
    boundaries: dict[str, list[tuple]] = {"region": [], "county": [], "city": []}
    pois: list[tuple[dict, object, str, int]] = []
    with open(features, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip().lstrip("\x1e")
            if not line:
                continue
            feature = json.loads(line)
            props = feature.get("properties") or {}
            geometry = feature.get("geometry")
            if not geometry:
                continue
            osm_type, osm_id = props.get("@type"), props.get("@id")
            if props.get("boundary") == "administrative" and geometry["type"] in ("Polygon", "MultiPolygon"):
                shp = shape(geometry)
                if not shp.is_valid:
                    shp = shp.buffer(0)
                level, name = props.get("admin_level"), props.get("name")
                if props.get("ISO3166-2") == region["subdivision_code"] or (level == "4" and name == region["name"]):
                    boundaries["region"].append((shp, name, osm_type, osm_id))
                elif level == levels["county"] and name:
                    boundaries["county"].append((shp, name, osm_type, osm_id))
                elif level == levels["city"] and name:
                    boundaries["city"].append((shp, name, osm_type, osm_id))
                continue
            category = category_for(props)
            other_state = region["country"] == "US" and props.get("addr:state") and \
                props["addr:state"].strip().upper() not in (region["subdivision_code"].split("-", 1)[1], region["name"].upper())
            if category and props.get("name") and osm_type in ("node", "way", "relation") and not other_state:
                pois.append((props, shape(geometry), osm_type, int(osm_id)))
    if boundaries["region"]:
        region_shape = boundaries["region"][0][0]
    else:
        # Some states' boundary relations are cut by the extract's edge (coastlines, large borders) and
        # osmium cannot build them. Fall back to the extract's own clipping polygon; businesses tagged
        # with another state are excluded below.
        region_shape = clip_polygon(region) if region.get("url") else None
        if region_shape is None:
            raise RuntimeError(f"Region boundary for {region['name']} not found in extract")
        log(f"Using the extract's clipping polygon as the {region['name']} boundary")
    trees = {kind: STRtree([item[0] for item in boundaries[kind]]) for kind in ("county", "city")}
    stats: Counter = Counter()

    def containing(kind: str, point):
        hits = trees[kind].query(point, predicate="within")
        if len(hits) == 0:
            return None
        return min((boundaries[kind][i] for i in hits), key=lambda item: item[0].area)

    places: list[dict] = []
    seen: set[str] = set()
    for props, geometry, osm_type, osm_id in pois:
        point = geometry if geometry.geom_type == "Point" else geometry.representative_point()
        if not region_shape.covers(point):
            stats["outside_region"] += 1
            continue
        source_id = f"{osm_type}/{osm_id}"
        if source_id in seen:
            continue
        seen.add(source_id)
        county = containing("county", point)
        city = containing("city", point)
        website, status = website_status(props.get("contact:website") or props.get("website") or props.get("url")
                                         or props.get("contact:facebook") or props.get("facebook") or props.get("contact:instagram"))
        street = " ".join(part for part in (props.get("addr:housenumber"), props.get("addr:street")) if part)
        address = ", ".join(part for part in (street, None if city else props.get("addr:city"), props.get("addr:postcode")) if part)
        source_url = f"https://www.openstreetmap.org/{source_id}"
        category = category_for(props)
        places.append({
            "source": "osm", "source_id": source_id, "source_url": source_url, "identity": identity_for(source_url),
            "name": props["name"].strip()[:300], "category": category, "country": region["country"],
            "subdivision_code": region["subdivision_code"], "subdivision_name": region["name"],
            "county_name": county[1] if county else None,
            "city_id": f"osm:{city[2]}:{city[3]}" if city else None, "city_name": city[1] if city else None,
            "address": address[:500], "phone": (props.get("contact:phone") or props.get("phone") or "")[:64] or None,
            "email": (props.get("contact:email") or props.get("email") or "")[:320] or None,
            "website": website, "website_status": status,
            "lat": round(point.y, 6), "lon": round(point.x, 6), "observed_at": observed_at,
            "details": with_details(None, osm_details(props) or {}),
        })
        stats["places"] += 1
        stats["status:" + status] += 1
        stats["with_city" if city else "without_city"] += 1
        stats["category:" + category] += 1
    for extra in (add_extra(places) if add_extra else []):
        point = Point(extra["lon"], extra["lat"])
        if not region_shape.covers(point):
            stats["outside_region"] += 1
            continue
        county, city = containing("county", point), containing("city", point)
        extra.update({"county_name": county[1] if county else None, "city_id": f"osm:{city[2]}:{city[3]}" if city else None,
                      "city_name": city[1] if city else None})
        places.append(extra)
        stats["places"] += 1
        stats["overture_added"] += 1
    return places, stats


COLUMNS = ["source", "source_id", "source_url", "identity", "name", "category", "country", "subdivision_code",
           "subdivision_name", "county_name", "city_id", "city_name", "address", "phone", "email", "website",
           "website_status", "lat", "lon", "observed_at", "details", *OVERTURE_FIELDS]


# The free database holds 500 MB; keep the catalogue under this so leads, messages and updates have room.
BUDGET_BYTES = 430 * 1024 * 1024
ROW_BYTES = 1200  # a stored business with its indexes and check result


def fit_budget(places: list[dict], room: int) -> list[dict]:
    """When the database is nearly full, leave out Overture-only businesses first (phone-only before email)."""
    if len(places) <= room:
        return places
    ranked = sorted(places, key=lambda p: (p["source"] == "overture", p["source"] == "overture" and not p.get("email")))
    kept = ranked[:room]
    if sum(p["source"] != "overture" for p in kept) < sum(p["source"] != "overture" for p in places):
        raise RuntimeError(f"Not enough database space for this region ({room} rows available, {len(places)} needed)")
    log(f"Database nearly full: keeping {len(kept)} of {len(places)} businesses (Overture-only ones left out first)")
    return kept


def load(database_url: str, region_key: str, region: dict, places: list[dict], timestamp: str | None, min_ratio: float,
         source_records: int | None = None, overture: bool = False, overture_only: bool = False) -> int:
    import psycopg

    with psycopg.connect(database_url, autocommit=True) as conn:
        dataset_id = conn.execute(
            """insert into public.datasets (source, region, region_name, source_url, source_timestamp, license, attribution, source_records)
               values ('osm_extract', %s, %s, %s, %s, %s, %s, %s) returning id""",
            (region_key, region["name"], region["url"], timestamp,
             OVERTURE_LICENSE.lstrip("; ") if overture_only else LICENSE + (OVERTURE_LICENSE if overture else ""),
             OVERTURE_ATTRIBUTION.lstrip("; ") if overture_only else ATTRIBUTION + (OVERTURE_ATTRIBUTION if overture else ""),
             source_records)).fetchone()[0]
        log(f"Dataset {dataset_id} loading")
        try:
            everything = len(places)
            if catalogue.catalogue_url():
                # The full catalogue goes to the catalogue database; the app database keeps only the businesses
                # that can be emailed (and any that are already leads).
                saved = catalogue.save_region(catalogue.catalogue_url(), region_key, dataset_id, places)
                log(f"Catalogue database: {saved} businesses saved for {region_key}")
                places = catalogue.for_app(places, catalogue.lead_identities(conn, [p["identity"] for p in places]))
                log(f"App database: keeping {len(places)} of {everything} (with an email address, or already a lead)")
                if not places:
                    raise RuntimeError("No business in this region has an email address")
            else:
                log("::warning::CATALOGUE_DATABASE_URL is not set: storing every business in the app database")
            with conn.transaction():
                # Serialize catalogue writes and leave headroom for lead data and enrichment.
                conn.execute("select pg_advisory_xact_lock(hashtext('leadhunter.catalogue_import'))")
                current_bytes = conn.execute("select pg_database_size(current_database())").fetchone()[0]
                previous = conn.execute("""select coalesce(sum(record_count), 0) from public.datasets
                                           where region = %s and status = 'active'""", (region_key,)).fetchone()[0]
                room = max(0, (BUDGET_BYTES - current_bytes) // ROW_BYTES) + previous
                places = fit_budget(places, room)
                with conn.cursor() as cursor:
                    with cursor.copy(f"copy public.places (dataset_id, {', '.join(COLUMNS)}) from stdin") as copy:
                        for place in places:
                            copy.write_row([dataset_id, *[place.get(column) for column in COLUMNS]])
                    total = cursor.execute("select public.activate_dataset(%s::uuid, %s::numeric)", (dataset_id, min_ratio)).fetchone()[0]
            log(f"Activated dataset {dataset_id} with {total} places")
            from notify import telegram
            telegram(f"📥 New businesses imported: {region.get('name', region_key)} now has {total:,} possible prospects"
                     + (f" with an email address ({everything:,} in the full catalogue)." if catalogue.catalogue_url() else "."))
            return total
        except Exception as error:
            conn.execute("select public.fail_dataset(%s::uuid, %s::text)", (dataset_id, str(error)[:1000]))
            from notify import telegram
            telegram(f"⚠️ Import of {region.get('name', region_key)} failed; the previous data is kept. {str(error)[:200]}")
            raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", choices=sorted(REGIONS))
    parser.add_argument("--due", type=int, metavar="N", help="Print (as JSON) up to N regions due for a refresh, oldest first, and exit")
    parser.add_argument("--refresh-days", type=int, default=30, help="A region is due when its last import is older than this")
    parser.add_argument("--no-overture", action="store_true", help="Skip Overture Maps matching and discovery")
    parser.add_argument("--overture-release", help="Overture release (default: latest)")
    parser.add_argument("--overture-limit", type=int, default=3000, help="Most Overture-only businesses to add per region")
    parser.add_argument("--keep-all", action="store_true", help="Store every business, not only possible prospects")
    parser.add_argument("--overture-only", action="store_true", help="Import from Overture Maps alone (no OpenStreetMap extract)")
    parser.add_argument("--overture-backup-limit", type=int, default=8000,
                        help="Most businesses to add per region when importing from Overture alone")
    parser.add_argument("--input", type=Path, help="Use a local .osm.pbf instead of downloading")
    parser.add_argument("--dry-run", action="store_true", help="Process without writing to the database")
    parser.add_argument("--max-records", type=int, default=250_000, help="Refuse loads larger than this (free-tier guard)")
    parser.add_argument("--min-ratio", type=float, default=0.5, help="Refuse loads smaller than this share of the active dataset")
    parser.add_argument("--sample", type=Path, help="Write the first 200 processed places to this JSON file")
    args = parser.parse_args()
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if args.due is not None:
        print(json.dumps(due_regions(database_url, args.due, args.refresh_days) if database_url else ROTATION[:args.due]))
        return 0
    if not args.region:
        parser.error("--region is required")
    region = REGIONS[args.region]
    if not args.dry_run and not database_url:
        print("DATABASE_URL is not set; use --dry-run to process without loading.", file=sys.stderr)
        return 2
    host = urlparse(database_url).hostname or ""
    if not args.dry_run and host.startswith("db.") and host.endswith(".supabase.co"):
        print("::error::SUPABASE_DB_URL uses Supabase's Direct connection (" + host + "), which is IPv6-only and unreachable "
              "from GitHub Actions. In Supabase click Connect, choose 'Session pooler', and use that string instead "
              "(user postgres.<project-ref>, host ending in pooler.supabase.com).", file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        pbf = args.input
        if not pbf and not args.overture_only:
            pbf = work / "extract.osm.pbf"
            log(f"Downloading {region['url']}")
            # Geofabrik briefly serves 404s while it publishes new extracts; wait, then try the OpenStreetMap France
            # mirror (same file layout) before giving up. A missed region is retried by the next scheduled run.
            current = indexed_url(args.region, region)
            if current and current != region["url"]:
                log(f"Geofabrik index lists {current}")
                region = {**region, "url": current}
            sources = [region["url"], region["url"], mirror_url(region["url"]), region["url"]]
            for attempt, url in enumerate(sources, start=1):
                try:
                    if url != region["url"]:
                        log(f"Trying mirror {url}")
                    download(url, pbf)
                    break
                except (urllib.error.URLError, TimeoutError, RuntimeError, subprocess.CalledProcessError) as error:
                    where = getattr(error, "url", None) or getattr(error, "filename", None)
                    log(f"Extract download attempt {attempt} failed: {error}" + (f" (final address {where})" if where and where != url else ""))
                    if attempt == len(sources):
                        if not overture_backup_allowed(args, database_url):
                            print(f"::error::Extract download failed for {args.region}: {error}", file=sys.stderr)
                            raise
                        print(f"::warning::OpenStreetMap extract unavailable for {args.region} ({error}); importing from Overture Maps only.",
                              file=sys.stderr)
                        pbf = None
                        break
                    time.sleep(30 * attempt)
        stats_overture: Counter = Counter()
        timestamp = None
        if pbf is None or args.overture_only:
            # Backup: Overture Maps alone, with Overture's own county and city boundaries.
            import overture_match
            release = args.overture_release or overture_match.latest_release()
            log(f"Overture-only import, release {release}")
            places = overture_only_places(region, release, args.overture_backup_limit, stats_overture)
            stats = Counter()
            region = {**region, "url": f"https://docs.overturemaps.org/release/{release}"}
        else:
            log(f"Extract size {pbf.stat().st_size / 1e6:.1f} MB")
            timestamp = source_timestamp(pbf)
            log(f"Source timestamp {timestamp}")
            features = filter_and_export(pbf, work)
            observed_at = timestamp or dt.datetime.now(dt.timezone.utc).isoformat()
            extra = None
            if not args.no_overture:
                import overture_match
                release = args.overture_release or overture_match.latest_release()
                log(f"Overture release {release}")
                extra = overture_step(region, release, args.overture_limit, stats_overture)
            try:
                places, stats = build_places(features, region, observed_at, extra)
            except RuntimeError as error:
                print(f"::error::{error}", file=sys.stderr)
                raise
    stats.update(stats_overture)
    overture_only = bool(stats.get("overture_only"))
    source_records = stats["places"] - stats["overture_added"] if not overture_only else stats["places"]
    if not args.keep_all:
        places = possible_prospects(places, stats)

    log("Summary: " + json.dumps(dict(sorted(stats.items())), indent=None))
    top_cities = Counter(p["city_name"] for p in places if p["city_name"]).most_common(10)
    log("Top cities: " + ", ".join(f"{name} ({count})" for name, count in top_cities))
    if args.sample:
        args.sample.write_text(json.dumps(places[:200], indent=2))
    if not places:
        print("No places found; refusing to load an empty dataset.", file=sys.stderr)
        return 1
    if len(places) > args.max_records:
        print(f"{len(places)} places exceeds --max-records {args.max_records}; refusing to load.", file=sys.stderr)
        return 1
    if args.dry_run:
        log("Dry run: nothing written")
        return 0
    load(database_url, args.region, region, places, timestamp, args.min_ratio, source_records, not args.no_overture,
         overture_only=overture_only)
    return 0


def overture_backup_allowed(args, database_url: str) -> bool:
    """Use the Overture-only backup only for regions not stored yet: a stored region keeps its existing data
    (which includes OpenStreetMap businesses) until the extract can be downloaded again."""
    if args.no_overture:
        return False
    if not database_url or args.dry_run:
        return True
    import psycopg
    with psycopg.connect(database_url) as conn:
        stored = conn.execute("select 1 from public.datasets where region = %s and status = 'active'", (args.region,)).fetchone()
    return stored is None


def due_regions(database_url: str, limit: int, refresh_days: int) -> list[str]:
    """Regions never imported first, then those whose last successful import is oldest; skip fresh ones."""
    import psycopg

    with psycopg.connect(database_url) as conn:
        last = dict(conn.execute("""select region, max(finished_at) from public.datasets
                                    where status in ('active', 'superseded') group by region""").fetchall())
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=refresh_days)
    due = [key for key in ROTATION if last.get(key) is None or last[key] < cutoff]
    due.sort(key=lambda key: (last.get(key) is not None, last.get(key) or cutoff, ROTATION.index(key)))
    return due[:limit]


if __name__ == "__main__":
    sys.exit(main())
