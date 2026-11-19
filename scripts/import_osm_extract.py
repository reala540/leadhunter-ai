#!/usr/bin/env python3
"""Import a regional OpenStreetMap extract (Geofabrik) into LeadHunter's stored discovery dataset.

Pipeline: download + checksum -> osmium tags-filter (business categories + admin boundaries) ->
osmium export (GeoJSON sequence) -> keep businesses inside the region boundary, assign county and
city from OSM boundaries -> load into Supabase in one transaction and activate only if the load is
complete. A failed or suspiciously small load leaves the previous active dataset untouched.

Usage:
  DATABASE_URL=... python scripts/import_osm_extract.py --region us-texas
  python scripts/import_osm_extract.py --region us-texas --dry-run           # no database writes
  python scripts/import_osm_extract.py --region us-texas --input file.osm.pbf --dry-run
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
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

from shapely import STRtree
from shapely.geometry import shape

ROOT = Path(__file__).resolve().parent.parent
CATEGORIES: dict[str, list[str]] = json.loads((ROOT / "data" / "categories.json").read_text())

# Regions that fit the Supabase free tier. Each maps to one Geofabrik extract and one subdivision.
REGIONS = {
    "us-texas": {"name": "Texas", "country": "US", "subdivision_code": "US-TX",
                 "url": "https://download.geofabrik.de/north-america/us/texas-latest.osm.pbf"},
    "us-florida": {"name": "Florida", "country": "US", "subdivision_code": "US-FL",
                   "url": "https://download.geofabrik.de/north-america/us/florida-latest.osm.pbf"},
    "us-georgia": {"name": "Georgia", "country": "US", "subdivision_code": "US-GA",
                   "url": "https://download.geofabrik.de/north-america/us/georgia-latest.osm.pbf"},
    "gb-wales": {"name": "Wales", "country": "GB", "subdivision_code": "GB-WLS",
                 "url": "https://download.geofabrik.de/europe/united-kingdom/wales-latest.osm.pbf"},
    "gb-england": {"name": "England", "country": "GB", "subdivision_code": "GB-ENG",
                   "url": "https://download.geofabrik.de/europe/united-kingdom/england-latest.osm.pbf"},
    "ca-ontario": {"name": "Ontario", "country": "CA", "subdivision_code": "CA-ON",
                   "url": "https://download.geofabrik.de/north-america/canada/ontario-latest.osm.pbf"},
    "au-new-south-wales": {"name": "New South Wales", "country": "AU", "subdivision_code": "AU-NSW",
                           "url": "https://download.geofabrik.de/australia-oceania/australia-latest.osm.pbf"},
}
# Admin levels used for county-like and city-like boundaries in each country.
LEVELS = {"US": {"county": "6", "city": "8"}, "GB": {"county": "6", "city": "8"},
          "CA": {"county": "6", "city": "8"}, "AU": {"county": "6", "city": "7"}}
THIRD_PARTY = ("facebook.com", "instagram.com", "linkedin.com", "linktr.ee", "yelp.com", "tiktok.com")
LICENSE = "Open Database License (ODbL) 1.0"
ATTRIBUTION = "© OpenStreetMap contributors, via Geofabrik extract"


def log(message: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {message}", flush=True)


def download(url: str, target: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "LeadHunterAI-importer/1.0"})
    with urllib.request.urlopen(request, timeout=120) as response, open(target, "wb") as out:
        while chunk := response.read(1 << 20):
            out.write(chunk)
    with urllib.request.urlopen(urllib.request.Request(url + ".md5", headers=request.headers), timeout=60) as response:
        expected = response.read().decode().split()[0]
    digest = hashlib.md5()
    with open(target, "rb") as handle:
        while chunk := handle.read(1 << 20):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise RuntimeError("Checksum mismatch for downloaded extract")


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


def identity_for(source_url: str) -> str:
    # Must match lib/discovery.ts: sha256(JSON.stringify(["osm", sourceUrl])).
    return hashlib.sha256(json.dumps(["osm", source_url], separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def category_for(tags: dict) -> str | None:
    for name, (key, value) in CATEGORIES.items():
        if name == "barber":
            continue  # same tag as hairdresser
        if tags.get(key) == value:
            return name
    return None


def build_places(features: Path, region: dict, observed_at: str) -> tuple[list[dict], Counter]:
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
            if category and props.get("name") and osm_type in ("node", "way", "relation"):
                pois.append((props, shape(geometry), osm_type, int(osm_id)))
    if not boundaries["region"]:
        raise RuntimeError(f"Region boundary for {region['name']} not found in extract")
    region_shape = boundaries["region"][0][0]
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
        })
        stats["places"] += 1
        stats["status:" + status] += 1
        stats["with_city" if city else "without_city"] += 1
        stats["category:" + category] += 1
    return places, stats


COLUMNS = ["source", "source_id", "source_url", "identity", "name", "category", "country", "subdivision_code",
           "subdivision_name", "county_name", "city_id", "city_name", "address", "phone", "email", "website",
           "website_status", "lat", "lon", "observed_at"]


def load(database_url: str, region_key: str, region: dict, places: list[dict], timestamp: str | None, min_ratio: float) -> int:
    import psycopg

    with psycopg.connect(database_url, autocommit=True) as conn:
        dataset_id = conn.execute(
            """insert into public.datasets (source, region, region_name, source_url, source_timestamp, license, attribution)
               values ('osm_extract', %s, %s, %s, %s, %s, %s) returning id""",
            (region_key, region["name"], region["url"], timestamp, LICENSE, ATTRIBUTION)).fetchone()[0]
        log(f"Dataset {dataset_id} loading")
        try:
            with conn.transaction():
                # Serialize catalogue writes and leave headroom for lead data and enrichment.
                conn.execute("select pg_advisory_xact_lock(hashtext('leadhunter.catalogue_import'))")
                current_bytes = conn.execute("select pg_database_size(current_database())").fetchone()[0]
                budget = 400 * 1024 * 1024
                if current_bytes + len(places) * 1024 > budget:
                    raise RuntimeError("Estimated staging writes would exceed the 400 MiB database budget")
                with conn.cursor() as cursor:
                    with cursor.copy(f"copy public.places (dataset_id, {', '.join(COLUMNS)}) from stdin") as copy:
                        for place in places:
                            copy.write_row([dataset_id, *[place[column] for column in COLUMNS]])
                    total = cursor.execute("select public.activate_dataset(%s::uuid, %s::numeric)", (dataset_id, min_ratio)).fetchone()[0]
            log(f"Activated dataset {dataset_id} with {total} places")
            return total
        except Exception as error:
            conn.execute("select public.fail_dataset(%s::uuid, %s::text)", (dataset_id, str(error)[:1000]))
            raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", required=True, choices=sorted(REGIONS))
    parser.add_argument("--input", type=Path, help="Use a local .osm.pbf instead of downloading")
    parser.add_argument("--dry-run", action="store_true", help="Process without writing to the database")
    parser.add_argument("--max-records", type=int, default=250_000, help="Refuse loads larger than this (free-tier guard)")
    parser.add_argument("--min-ratio", type=float, default=0.5, help="Refuse loads smaller than this share of the active dataset")
    parser.add_argument("--sample", type=Path, help="Write the first 200 processed places to this JSON file")
    args = parser.parse_args()
    region = REGIONS[args.region]
    database_url = os.environ.get("DATABASE_URL", "").strip()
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
        if not pbf:
            pbf = work / "extract.osm.pbf"
            log(f"Downloading {region['url']}")
            for attempt in range(1, 4):
                try:
                    download(region["url"], pbf)
                    break
                except (urllib.error.URLError, TimeoutError, RuntimeError) as error:
                    log(f"Extract download attempt {attempt} failed: {error}")
                    if attempt == 3:
                        print(f"::error::Geofabrik download or checksum failed for {args.region}: {error}", file=sys.stderr)
                        raise
                    time.sleep(attempt * 5)
        log(f"Extract size {pbf.stat().st_size / 1e6:.1f} MB")
        timestamp = source_timestamp(pbf)
        log(f"Source timestamp {timestamp}")
        features = filter_and_export(pbf, work)
        observed_at = timestamp or dt.datetime.now(dt.timezone.utc).isoformat()
        try:
            places, stats = build_places(features, region, observed_at)
        except RuntimeError as error:
            print(f"::error::{error}", file=sys.stderr)
            raise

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
    load(database_url, args.region, region, places, timestamp, args.min_ratio)
    return 0


if __name__ == "__main__":
    sys.exit(main())
