#!/usr/bin/env python3
"""Enrich the active stored dataset with prospect evidence.

  overture  match businesses to Overture Maps Places (websites, social profiles, phones, closures)
  webcheck  check websites for businesses whose check is missing or older than --max-age-days

Usage:
  DATABASE_URL=... python scripts/enrich_places.py --region us-texas overture
  DATABASE_URL=... python scripts/enrich_places.py --region us-texas webcheck --limit 8000 [--city Austin]
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import os
import sys
import time
from collections import Counter

import psycopg
from psycopg.types.json import Jsonb

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import overture_match  # noqa: E402
import webcheck  # noqa: E402


def log(message: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {message}", flush=True)


def refresh_search(conn) -> None:
    """Rebuild the app's precomputed search tables so new check results appear on Discover."""
    started = time.time()
    conn.execute("select public.refresh_place_search()")
    log(f"Refreshed search tables in {time.time() - started:.1f}s")


def start_run(conn, kind: str, region: str, release: str | None = None):
    return conn.execute("insert into public.enrichment_runs (kind, region, release) values (%s, %s, %s) returning id",
                        (kind, region, release)).fetchone()[0]


def finish_run(conn, run_id, status: str, processed: int, summary: dict, error: str | None = None):
    conn.execute("""update public.enrichment_runs set status = %s, processed = %s, summary = %s, error = %s, finished_at = now()
                    where id = %s""", (status, processed, Jsonb(summary), error, run_id))


def active_places(conn, region: str, columns: str, where: str = "", params: tuple = ()):
    return conn.execute(f"""select {columns} from public.places p join public.datasets d on d.id = p.dataset_id
                            left join public.place_checks c on c.identity = p.identity
                            where d.status = 'active' and d.region = %s {where}""", (region, *params)).fetchall()


def run_overture(conn, region: str, force: bool, release: str | None) -> dict:
    release = release or overture_match.latest_release()
    rows = active_places(conn, region, "p.identity, p.name, p.phone, p.lat, p.lon, c.overture_release")
    if not rows:
        raise RuntimeError(f"No active dataset for {region}")
    pending = [row for row in rows if force or row[5] != release]
    log(f"Overture {release}: {len(pending)} of {len(rows)} businesses need matching")
    if not pending:
        return {"release": release, "matched": 0, "skipped": len(rows)}
    run_id = start_run(conn, "overture", region, release)
    try:
        lats = [row[3] for row in pending if row[3] is not None]
        lons = [row[4] for row in pending if row[4] is not None]
        bbox = (min(lons) - 0.02, min(lats) - 0.02, max(lons) + 0.02, max(lats) + 0.02)
        started = time.time()
        index = overture_match.build_index(overture_match.load_overture(release, bbox))
        log(f"Loaded Overture places in {time.time() - started:.0f}s")
        stats: Counter = Counter()
        records = []
        now = dt.datetime.now(dt.timezone.utc)
        for identity, name, phone, lat, lon, _ in pending:
            match = overture_match.match_place({"name": name, "phone": phone, "lat": lat, "lon": lon}, index) if lat is not None else None
            if not match:
                stats["unmatched"] += 1
                records.append((identity, release, now, None, None, None, None, None, None, None, None, None, None, None))
                continue
            stats["matched_" + match["overture_match"]] += 1
            stats["status_" + str(match["overture_status"])] += 1
            stats["with_website" if match["overture_websites"] else "with_social_only" if match["overture_socials"] else "no_web_presence"] += 1
            records.append((identity, release, now, match["overture_id"], match["overture_name"], match["overture_match"],
                            match["overture_distance_m"], match["overture_similarity"], match["overture_websites"],
                            match["overture_socials"], match["overture_phones"], match["overture_sources"], match["overture_status"],
                            match["overture_emails"]))
            if match["overture_emails"]:
                stats["with_email"] += 1
        with conn.transaction():
            conn.execute("""create temp table overture_stage (identity text, overture_release text, overture_checked_at timestamptz,
                overture_id text, overture_name text, overture_match text, overture_distance_m real, overture_similarity real,
                overture_websites text[], overture_socials text[], overture_phones text[], overture_sources text[], overture_status text,
                overture_emails text[]) on commit drop""")
            with conn.cursor().copy("copy overture_stage from stdin") as copy:
                for record in records:
                    copy.write_row(record)
            conn.execute("""insert into public.place_checks as c (identity, overture_release, overture_checked_at, overture_id, overture_name,
                  overture_match, overture_distance_m, overture_similarity, overture_websites, overture_socials, overture_phones,
                  overture_sources, overture_status, overture_emails)
                select * from overture_stage
                on conflict (identity) do update set overture_release = excluded.overture_release,
                  overture_checked_at = excluded.overture_checked_at, overture_id = excluded.overture_id,
                  overture_name = excluded.overture_name, overture_match = excluded.overture_match,
                  overture_distance_m = excluded.overture_distance_m, overture_similarity = excluded.overture_similarity,
                  overture_websites = excluded.overture_websites, overture_socials = excluded.overture_socials,
                  overture_phones = excluded.overture_phones, overture_sources = excluded.overture_sources,
                  overture_status = excluded.overture_status, overture_emails = excluded.overture_emails""")
        summary = {"release": release, **dict(stats)}
        refresh_search(conn)
        finish_run(conn, run_id, "completed", len(records), summary)
        log("Overture summary: " + json.dumps(summary))
        return summary
    except Exception as error:
        finish_run(conn, run_id, "failed", 0, {}, str(error)[:1000])
        raise


async def run_webcheck(conn, region: str, limit: int, max_age_days: int, city: str | None, concurrency: int) -> dict:
    rows = active_places(conn, region, """p.identity, p.name, p.country, coalesce(p.city_name, p.county_name, ''), p.address, p.phone,
        p.website, c.overture_websites, c.overture_phones""",
        """and coalesce(c.overture_status, '') <> 'permanently_closed'
           and (c.web_checked_at is null or c.web_checked_at < now() - make_interval(days => %s)
                or c.overture_checked_at > c.web_checked_at)
           order by (p.city_name is not distinct from %s) desc, (p.website_status <> 'website_candidate') desc,
                    c.web_checked_at nulls first, p.identity
           limit %s""", (max_age_days, city, limit))
    log(f"Website check: {len(rows)} businesses due (limit {limit})")
    if not rows:
        return {"checked": 0}
    run_id = start_run(conn, "webcheck", region)
    stats: Counter = Counter()
    done = 0
    try:
        async with webcheck.Checker(concurrency=concurrency) as checker:
            for start in range(0, len(rows), 400):
                batch = rows[start:start + 400]
                businesses = [{"identity": r[0], "name": r[1], "country": r[2], "city": r[3], "address": r[4], "phone": r[5],
                               "website": r[6], "overture_websites": r[7] or [], "phones": r[8] or []} for r in batch]
                results = await asyncio.gather(*(checker.check(b) for b in businesses))
                now = dt.datetime.now(dt.timezone.utc)
                with conn.transaction():
                    for business, outcome in zip(businesses, results):
                        stats[outcome["status"]] += 1
                        conn.execute("""insert into public.place_checks (identity, web_status, web_url, web_reason, web_signals, web_checked_at)
                            values (%s, %s, %s, %s, %s, %s)
                            on conflict (identity) do update set web_status = excluded.web_status, web_url = excluded.web_url,
                              web_reason = excluded.web_reason, web_signals = excluded.web_signals, web_checked_at = excluded.web_checked_at""",
                                     (business["identity"], outcome["status"], outcome["url"], outcome["reason"], Jsonb(outcome["signals"]), now))
                done += len(batch)
                if done % 4000 == 0:
                    refresh_search(conn)  # make progress visible in the app during long runs
                conn.execute("update public.enrichment_runs set processed = %s, summary = %s where id = %s", (done, Jsonb(dict(stats)), run_id))
                log(f"Checked {done}/{len(rows)}: {dict(stats)}")
        refresh_search(conn)
        finish_run(conn, run_id, "completed", done, dict(stats))
        return dict(stats)
    except Exception as error:
        finish_run(conn, run_id, "failed", done, dict(stats), str(error)[:1000])
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", required=True)
    sub = parser.add_subparsers(dest="command", required=True)
    overture = sub.add_parser("overture")
    overture.add_argument("--force", action="store_true", help="Re-match even if the release has not changed")
    overture.add_argument("--release", help="Overture release (default: latest)")
    check = sub.add_parser("webcheck")
    check.add_argument("--limit", type=int, default=8000)
    check.add_argument("--max-age-days", type=int, default=30)
    check.add_argument("--city", help="Check businesses in this city first")
    check.add_argument("--concurrency", type=int, default=40)
    args = parser.parse_args()
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    with psycopg.connect(database_url, autocommit=True) as conn:
        if args.command == "overture":
            run_overture(conn, args.region, args.force, args.release)
        else:
            asyncio.run(run_webcheck(conn, args.region, args.limit, args.max_age_days, args.city, args.concurrency))
    return 0


if __name__ == "__main__":
    sys.exit(main())
