#!/usr/bin/env python3
"""Check stored businesses for a website of their own (Overture matching happens during each import).

  webcheck  check businesses whose check is missing or older than --max-age-days, across every region

Usage:
  DATABASE_URL=... python scripts/enrich_places.py webcheck --limit 6000
  DATABASE_URL=... python scripts/enrich_places.py --region us-texas webcheck
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import os
import sys
import time
from collections import Counter

import psycopg
from psycopg.types.json import Jsonb

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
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


async def run_webcheck(conn, limit: int, max_age_days: int, concurrency: int, region: str | None = None) -> dict:
    """Check the businesses most in need of a website check across every stored region: never checked first,
    then those reachable by email, then phone; each is re-checked after max_age_days."""
    rows = conn.execute("""
        select p.identity, p.name, p.country, coalesce(p.city_name, p.county_name, ''), p.address, p.phone, p.website,
               p.overture_websites, p.overture_phones
        from public.places p join public.datasets d on d.id = p.dataset_id
        where d.status = 'active' and (%s::text is null or d.region = %s) and p.prospect_status <> 'closed'
          and (p.web_checked_at is null or p.web_checked_at < now() - make_interval(days => %s))
        order by p.web_checked_at asc nulls first, p.contact_rank, p.identity
        limit %s""", (region, region, max_age_days, limit)).fetchall()
    seen: set[str] = set()
    rows = [row for row in rows if not (row[0] in seen or seen.add(row[0]))]
    log(f"Website check: {len(rows)} businesses due (limit {limit})")
    if not rows:
        return {"checked": 0}
    run_id = start_run(conn, "webcheck", region or "all")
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
                # Detailed signals are kept only where a person may need to look (unclear or broken sites).
                records = [(b["identity"], o["status"], o["url"], o["reason"],
                            Jsonb(o["signals"]) if o["status"] in ("ambiguous", "broken") else None, now)
                           for b, o in zip(businesses, results)]
                stats.update(o["status"] for o in results)
                with conn.transaction(), conn.cursor() as cursor:
                    cursor.executemany("""insert into public.place_checks (identity, web_status, web_url, web_reason, web_signals, web_checked_at)
                        values (%s, %s, %s, %s, %s, %s)
                        on conflict (identity) do update set web_status = excluded.web_status, web_url = excluded.web_url,
                          web_reason = excluded.web_reason, web_signals = excluded.web_signals, web_checked_at = excluded.web_checked_at""",
                                       records)
                    cursor.executemany("""update public.places set web_status = %s, web_url = %s, web_reason = %s, web_checked_at = %s
                        where identity = %s""", [(r[1], r[2], r[3], r[5], r[0]) for r in records])
                done += len(batch)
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
    parser.add_argument("--region", help="Only check this region (default: every stored region)")
    sub = parser.add_subparsers(dest="command", required=True)
    check = sub.add_parser("webcheck")
    check.add_argument("--limit", type=int, default=6000)
    check.add_argument("--max-age-days", type=int, default=75)
    check.add_argument("--concurrency", type=int, default=40)
    args = parser.parse_args()
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    with psycopg.connect(database_url, autocommit=True) as conn:
        asyncio.run(run_webcheck(conn, args.limit, args.max_age_days, args.concurrency, args.region))
    return 0


if __name__ == "__main__":
    sys.exit(main())
