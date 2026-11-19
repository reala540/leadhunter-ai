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


def is_third_party(url: str) -> bool:
    host = re.sub(r"^https?://", "", url.strip().lower()).split("/")[0].split(":")[0].removeprefix("www.").rstrip(".")
    return any(host == domain or host.endswith("." + domain) for domain in THIRD_PARTY)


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
        "overture_status": candidate.get("operating_status"),
    }


def load_overture(release: str, bbox: tuple[float, float, float, float]):
    """Read Overture places inside a bounding box (min_lon, min_lat, max_lon, max_lat) with PyArrow."""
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
    table = dataset.to_table(columns=["id", "names", "websites", "socials", "phones", "emails", "operating_status", "sources", "bbox"], filter=expression)
    for batch in table.to_batches(max_chunksize=50_000):
        for row in batch.to_pylist():
            yield {
                "id": row["id"], "name": (row.get("names") or {}).get("primary"), "websites": row.get("websites"),
                "socials": row.get("socials"), "phones": row.get("phones"), "emails": row.get("emails"),
                "operating_status": row.get("operating_status"),
                "sources": [source.get("dataset") for source in (row.get("sources") or [])],
                "lat": row["bbox"]["ymin"], "lon": row["bbox"]["xmin"],
            }
