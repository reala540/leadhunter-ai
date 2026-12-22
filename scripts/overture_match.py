"""Match stored OpenStreetMap businesses to Overture Maps Places and record Overture's website,
social-profile, phone and operating-status evidence.

Matching is deliberately conservative: a pair matches only when the same phone number appears
within 1 km, or a closely similar name lies within 150 m. Ambiguous candidates are left unmatched.
Overture Places contains no OpenStreetMap data, so its websites are independent evidence.
"""
from __future__ import annotations

import json
import math
import os
import re
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from difflib import SequenceMatcher
from pathlib import Path

BUCKET = "overturemaps-us-west-2"
LICENSE = "CDLA-Permissive-2.0 / Apache-2.0 / CC0 (per source)"
ATTRIBUTION = "© Overture Maps Foundation"
HOSTED_SITE_DOMAINS = json.loads((Path(__file__).resolve().parent.parent / "data" / "hosted_site_domains.json").read_text())
THIRD_PARTY = tuple(json.loads((Path(__file__).resolve().parent.parent / "data" / "third_party_hosts.json").read_text()))
STOPWORDS = {"the", "and", "of", "ltd", "limited", "llc", "inc", "co", "company", "corp", "plc", "llp", "pty", "a", "an", "at",
             "on", "in", "by", "&", "atx", "tx"}


def latest_release(fetch=urllib.request.urlopen) -> str:
    url = f"https://{BUCKET}.s3.us-west-2.amazonaws.com/?list-type=2&prefix=release/&delimiter=/"
    with fetch(url, timeout=30) as response:
        root = ET.fromstring(response.read())
    namespace = {"s3": root.tag.split("}")[0].strip("{")} if root.tag.startswith("{") else {}
    prefixes = [node.text for node in root.iter(("{%s}" % namespace["s3"] if namespace else "") + "Prefix")]
    releases = sorted(p.split("/")[1] for p in prefixes if p and re.fullmatch(r"release/\d{4}-\d{2}-\d{2}\.\d+/", p))
    if not releases:
        raise RuntimeError("No Overture releases found")
    return releases[-1]


def is_builder_site(url: str) -> bool:
    host = re.sub(r"^https?://", "", url.strip().lower()).split("/")[0].split(":")[0].removeprefix("www.").rstrip(".")
    return any(host.endswith("." + domain) for domain in HOSTED_SITE_DOMAINS)


def is_third_party(url: str) -> bool:
    host = re.sub(r"^https?://", "", url.strip().lower()).split("/")[0].split(":")[0].removeprefix("www.").rstrip(".")
    hosted = any(host.endswith("." + domain) for domain in HOSTED_SITE_DOMAINS)
    return not hosted and any(host == domain or host.endswith("." + domain) for domain in THIRD_PARTY)


def normalize_name(name: str) -> str:
    text = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower().replace("'", "").replace("’", "")
    return " ".join(token for token in re.split(r"[^a-z0-9]+", text) if token and token not in STOPWORDS)


def phone_digits(phone: str | None) -> str | None:
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    return digits[-10:] if len(digits) >= 10 else None


def distance_m(lat1, lon1, lat2, lon2) -> float:
    rad = math.radians
    a = math.sin(rad(lat2 - lat1) / 2) ** 2 + math.cos(rad(lat1)) * math.cos(rad(lat2)) * math.sin(rad(lon2 - lon1) / 2) ** 2
    return 6_371_000 * 2 * math.asin(math.sqrt(a))


def name_similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    ta, tb = set(a.split()), set(b.split())
    overlap = len(ta & tb) / max(1, min(len(ta), len(tb)))
    return max(SequenceMatcher(None, a, b).ratio(), overlap if min(len(ta), len(tb)) >= 2 or len(next(iter(ta & tb), "")) >= 5 else 0)


CELL = 0.01  # ~1 km grid cells
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}")


def build_index(rows):
    index: dict[tuple[int, int], list[dict]] = {}
    for row in rows:
        if row.get("lat") is None or row.get("lon") is None:
            continue
        row["_name"] = normalize_name(row.get("name") or "")
        row["_phones"] = {d for d in (phone_digits(p) for p in (row.get("phones") or [])) if d}
        index.setdefault((int(row["lat"] // CELL), int(row["lon"] // CELL)), []).append(row)
    return index


def match_place(place: dict, index) -> dict | None:
    lat, lon = place["lat"], place["lon"]
    name = normalize_name(place["name"])
    phone = phone_digits(place.get("phone"))
    cell = (int(lat // CELL), int(lon // CELL))
    best, best_score, runner_up = None, 0.0, 0.0
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            for candidate in index.get((cell[0] + dy, cell[1] + dx), []):
                dist = distance_m(lat, lon, candidate["lat"], candidate["lon"])
                if dist > 1000:
                    continue
                similarity = name_similarity(name, candidate["_name"])
                method, score = None, 0.0
                if phone and phone in candidate["_phones"] and similarity >= 0.5:
                    method, score = "phone", 2.0 + similarity - dist / 10_000
                elif dist <= 150 and similarity >= 0.85:
                    method, score = "name", similarity - dist / 1_000
                if method and score > best_score:
                    runner_up, best_score = best_score, score
                    best = {"candidate": candidate, "method": method, "distance": dist, "similarity": similarity}
                elif method and score > runner_up:
                    runner_up = score
    if not best:
        return None
    # Two different Overture records matching almost equally well is ambiguous: do not guess.
    if runner_up and best_score - runner_up < 0.02 and best["candidate"]["_name"] != name:
        return None
    candidate = best["candidate"]
    websites = [w for w in (candidate.get("websites") or []) if w]
    socials = [s for s in (candidate.get("socials") or []) if s]
    return {
        "overture_id": candidate["id"], "overture_name": candidate.get("name"), "overture_match": best["method"],
        "overture_distance_m": round(best["distance"], 1), "overture_similarity": round(best["similarity"], 3),
        "overture_websites": [w for w in websites if not is_third_party(w)],
        "overture_socials": socials + [w for w in websites if is_third_party(w)],
        "overture_phones": sorted(candidate.get("phones") or []),
        "overture_emails": sorted({e.strip().lower() for e in (candidate.get("emails") or []) if e and EMAIL.fullmatch(e.strip())}),
        "overture_sources": sorted({s for s in (candidate.get("sources") or []) if s and not s.startswith("Overture")}),
        "overture_status": candidate.get("operating_status"), "overture_category": candidate.get("category"),
    }


# Overture taxonomy categories that correspond to the app's business categories.
CATEGORY_MAP = {
    "cafe": ["cafe", "coffee_shop", "tea_room"], "bakery": ["bakery", "donut_shop"], "hairdresser": ["hair_salon"],
    "barber": ["barber"], "beauty_salon": ["beauty_salon", "nail_salon", "day_spa", "waxing", "skin_care_and_makeup", "eyelash_service"],
    "florist": ["florist", "flowers_and_gifts_store"],
    "car_repair": ["automotive_repair", "auto_body_shop", "tire_dealer_and_repair", "oil_change_station", "auto_glass_service"],
    "dentist": ["dental_clinic", "general_dentistry", "dentist", "cosmetic_dentist"], "fast_food": ["fast_food_restaurant", "burger_restaurant"],
    "pub": ["bar", "pub", "sports_bar"], "veterinary": ["veterinarian", "animal_hospital"], "butcher": ["butcher_shop", "meat_shop"],
    "clothes": ["clothing_store", "womens_clothing_store", "mens_clothing_store", "fashion_boutique"],
    "laundry": ["laundromat", "dry_cleaning", "laundry_service"], "car_wash": ["car_wash", "auto_detailing"], "gym": ["gym"],
    "plumber": ["plumbing"], "electrician": ["electrician"], "carpenter": ["carpenter", "cabinet_maker"],
    "painter": ["painting", "house_painting"], "photographer": ["photographer", "event_photography_service"],
    "tailor": ["sewing_and_alterations", "tailor"], "restaurant": ["restaurant"],
}
_CATEGORY_BY_TAXONOMY = {value: name for name, values in CATEGORY_MAP.items() for value in values}
# Broad Overture groups worth reading as match candidates; everything else (parks, schools, banks...) is skipped
# while streaming so a large state fits in a GitHub runner's memory.
RELATED_GROUPS = {
    "personal_or_beauty_service", "restaurant", "casual_eatery", "automotive_service", "food_and_beverage_store",
    "fashion_and_apparel_store", "home_service", "sport_or_fitness_facility", "gym", "fitness_studio", "animal_or_pet_service",
    "dental_clinic", "laundry_service", "coffee_shop", "cafe", "bar", "pub", "fast_food_restaurant", "flowers_and_gifts_store",
    "media_service", "event_or_party_service", "wellness_service", "food_truck_stand", "smoothie_juice_bar", "lounge",
    "building_or_construction_service", "specialty_store", "personal_care_and_beauty_store", "non_alcoholic_beverage_venue",
}


def app_category(taxonomy: str | None) -> str | None:
    if not taxonomy:
        return None
    if taxonomy in _CATEGORY_BY_TAXONOMY:
        return _CATEGORY_BY_TAXONOMY[taxonomy]
    return "restaurant" if taxonomy.endswith("_restaurant") else None


def in_region(row: dict, country: str, subdivision_code: str) -> bool:
    """Overture writes US states as "US-TX" or "TX"; rows without a region stay as matching candidates only."""
    return row.get("country") == country and row.get("region") in (subdivision_code, subdivision_code.split("-", 1)[1])


def discover(rows, matched_ids: set[str], known_phones: set[str], country: str, subdivision_code: str,
             min_confidence: float = 0.9, limit: int = 5000, allow_builder_sites: bool = False) -> list[dict]:
    """Overture businesses that OpenStreetMap lacks and that could need a website: open, in an app category,
    confident, reachable by email or phone, and without a website of their own. Emails first."""
    found = []
    for row in rows:
        if row["id"] in matched_ids or not in_region(row, country, subdivision_code) or not row.get("name"):
            continue
        category = app_category(row.get("category"))
        if not category or row.get("operating_status") not in (None, "open") or (row.get("confidence") or 0) < min_confidence:
            continue
        if row.get("brand"):
            continue  # part of a chain
        websites = [w for w in (row.get("websites") or []) if w]
        own = [w for w in websites if not is_third_party(w)]
        if own and not (allow_builder_sites and all(is_builder_site(w) for w in own)):
            continue
        emails = sorted({e.strip().lower() for e in (row.get("emails") or []) if e and EMAIL.fullmatch(e.strip())})
        phones = [p for p in (row.get("phones") or []) if p]
        if not emails and not phones:
            continue
        if any(phone_digits(p) in known_phones for p in phones if phone_digits(p)):
            continue  # the same business is already stored from OpenStreetMap
        found.append({**row, "app_category": category, "clean_emails": emails, "clean_phones": phones, "builder_sites": own,
                      "socials": [s for s in (row.get("socials") or []) if s] + [w for w in websites if is_third_party(w)]})
    found.sort(key=lambda row: (not row["clean_emails"], -(row.get("confidence") or 0), row["id"]))
    return found[:limit]


def load_overture(release: str, bbox: tuple[float, float, float, float], country: str | None = None,
                  subdivision_code: str | None = None):
    """Stream Overture places inside a bounding box (min_lon, min_lat, max_lon, max_lat) with PyArrow.
    With a country and subdivision, places addressed to other states or countries are skipped."""
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.dataset as ds
    import pyarrow.fs as pafs

    kwargs = {"anonymous": True, "region": "us-west-2"}
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    if proxy:
        kwargs["proxy_options"] = proxy
    if os.environ.get("AWS_CA_BUNDLE"):
        kwargs["tls_ca_file_path"] = os.environ["AWS_CA_BUNDLE"]
    fs = pafs.S3FileSystem(**kwargs)
    base = f"{BUCKET}/release/{release}/theme=places/type=place/"
    files = [info.path for info in fs.get_file_info(pafs.FileSelector(base)) if info.type == pafs.FileType.File]
    dataset = ds.dataset(files, filesystem=fs, format="parquet")
    min_lon, min_lat, max_lon, max_lat = bbox
    expression = ((pc.field("bbox", "xmin") >= min_lon) & (pc.field("bbox", "xmin") <= max_lon)
                  & (pc.field("bbox", "ymin") >= min_lat) & (pc.field("bbox", "ymin") <= max_lat))
    columns = ["id", "names", "websites", "socials", "phones", "emails", "operating_status", "sources", "bbox",
               "taxonomy", "basic_category", "confidence", "addresses", "brand"]
    short = subdivision_code.split("-", 1)[1] if subdivision_code else None
    wanted = pa.array(sorted(set(_CATEGORY_BY_TAXONOMY) | RELATED_GROUPS))
    for batch in dataset.to_batches(columns=columns, filter=expression, batch_size=20_000,
                                     batch_readahead=2, fragment_readahead=1):
        taxonomy_column = pc.struct_field(batch.column("taxonomy"), "primary")
        keep = pc.or_kleene(pc.or_kleene(pc.is_in(taxonomy_column, wanted), pc.ends_with(taxonomy_column, "_restaurant")),
                            pc.is_in(batch.column("basic_category"), wanted))
        batch = batch.filter(pc.fill_null(keep, False))
        for row in batch.to_pylist():
            taxonomy = (row.get("taxonomy") or {}).get("primary")
            if not app_category(taxonomy) and row.get("basic_category") not in RELATED_GROUPS:
                continue
            address = (row.get("addresses") or [None])[0] or {}
            if country and address.get("country") and (address.get("country") != country or
                                                        (address.get("region") and address.get("region") not in (subdivision_code, short))):
                continue
            yield {
                "id": row["id"], "name": (row.get("names") or {}).get("primary"), "websites": row.get("websites"),
                "socials": row.get("socials"), "phones": row.get("phones"), "emails": row.get("emails"),
                "operating_status": row.get("operating_status"),
                "sources": [source.get("dataset") for source in (row.get("sources") or [])],
                "lat": row["bbox"]["ymin"], "lon": row["bbox"]["xmin"],
                "category": taxonomy, "confidence": row.get("confidence"),
                "brand": ((row.get("brand") or {}).get("names") or {}).get("primary") or (row.get("brand") or {}).get("wikidata"),
                "country": address.get("country"), "region": address.get("region"),
                "address": ", ".join(part for part in (address.get("freeform"), address.get("postcode")) if part),
                "locality": address.get("locality"),
            }


def load_division_areas(release: str, country: str, subdivision_code: str):
    """Overture's boundaries for one state/province: the region itself, its counties and its localities (cities and
    towns), as (subtype, id, name, shapely geometry). Used when no OpenStreetMap extract is available."""
    import pyarrow.compute as pc
    import pyarrow.dataset as ds
    import pyarrow.fs as pafs
    from shapely import from_wkb

    kwargs = {"anonymous": True, "region": "us-west-2"}
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    if proxy:
        kwargs["proxy_options"] = proxy
    if os.environ.get("AWS_CA_BUNDLE"):
        kwargs["tls_ca_file_path"] = os.environ["AWS_CA_BUNDLE"]
    fs = pafs.S3FileSystem(**kwargs)
    base = f"{BUCKET}/release/{release}/theme=divisions/type=division_area/"
    files = [info.path for info in fs.get_file_info(pafs.FileSelector(base)) if info.type == pafs.FileType.File]
    table = ds.dataset(files, filesystem=fs, format="parquet").to_table(
        columns=["id", "subtype", "names", "geometry", "is_land"],
        filter=(pc.field("country") == country) & (pc.field("region") == subdivision_code)
        & pc.field("subtype").isin(["region", "county", "locality"]))
    areas = []
    for row in table.to_pylist():
        if row.get("is_land") is False or not row.get("geometry"):
            continue
        areas.append((row["subtype"], row["id"], (row.get("names") or {}).get("primary") or "", from_wkb(row["geometry"])))
    return areas
