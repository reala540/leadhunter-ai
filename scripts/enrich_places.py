#!/usr/bin/env python3
"""Check stored businesses for a website of their own (Overture matching happens during each import).

  webcheck  check businesses whose check is missing or older than --max-age-days, across every region
  leads     check saved leads that have not been verified yet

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
from notify import telegram  # noqa: E402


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
    """Check the businesses most in need of a website check across every stored region: never checked first, then
    checks that did not finish (retried up to MAX_ATTEMPTS times, at least 6 hours apart), then the oldest; email
    before phone. Each completed check is repeated after max_age_days."""
    rows = conn.execute("""
        select p.identity, p.name, p.country, coalesce(p.city_name, p.county_name, ''), p.address, p.phone, p.website,
               p.overture_websites, p.overture_phones, p.overture_socials, p.email, p.category
        from public.places p join public.datasets d on d.id = p.dataset_id
        where d.status = 'active' and (%s::text is null or d.region = %s) and p.prospect_status <> 'closed'
          and p.research_status is distinct from 'website'  -- deep research already confirmed its website
          and p.web_status is distinct from 'owned' and p.web_status is distinct from 'exists'  -- a website, once found, is final
          and (p.web_checked_at is null
               or (p.web_status is distinct from 'incomplete' and p.web_checked_at < now() - make_interval(days => %s))
               or (p.web_status = 'incomplete' and p.web_attempts < %s and p.web_checked_at < now() - interval '6 hours'))
        order by (p.web_checked_at is null) desc, (p.web_status = 'incomplete') desc, p.contact_rank, p.web_checked_at, p.identity
        limit %s""", (region, region, max_age_days, MAX_ATTEMPTS, limit)).fetchall()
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
                               "website": r[6], "overture_websites": r[7] or [], "phones": r[8] or [], "overture_socials": r[9] or [], "email": r[10],
                               "category": r[11]} for r in batch]
                results = await asyncio.gather(*(checker.check(b) for b in businesses))
                now = dt.datetime.now(dt.timezone.utc)
                # Detailed signals are kept only where a person may need to look (unclear or broken sites).
                records = [(b["identity"], o["status"], o["url"], o["reason"],
                            Jsonb(o["signals"]) if o["status"] in ("ambiguous", "broken") else None, now, o.get("improvements") or None)
                           for b, o in zip(businesses, results)]
                stats.update(o["status"] for o in results)
                with conn.transaction(), conn.cursor() as cursor:
                    # An incomplete check counts an attempt and keeps any earlier finding's details out of the way;
                    # a finished check resets the count.
                    cursor.executemany("""insert into public.place_checks (identity, web_status, web_url, web_reason, web_signals, web_checked_at,
                          web_improvements, web_attempts)
                        values (%s, %s, %s, %s, %s, %s, %s, case when %s = 'incomplete' then 1 else 0 end)
                        on conflict (identity) do update set web_status = excluded.web_status, web_url = excluded.web_url,
                          web_reason = excluded.web_reason, web_signals = excluded.web_signals, web_checked_at = excluded.web_checked_at,
                          web_improvements = excluded.web_improvements,
                          web_attempts = case when excluded.web_status = 'incomplete' then place_checks.web_attempts + 1 else 0 end""",
                                       [(*r, r[1]) for r in records])
                    cursor.executemany("""update public.places set web_status = %s, web_url = %s, web_reason = %s, web_checked_at = %s,
                          web_improvements = %s, web_attempts = case when %s = 'incomplete' then web_attempts + 1 else 0 end
                        where identity = %s""", [(r[1], r[2], r[3], r[5], r[6], r[1], r[0]) for r in records])
                done += len(batch)
                conn.execute("update public.enrichment_runs set processed = %s, summary = %s where id = %s", (done, Jsonb(dict(stats)), run_id))
                log(f"Checked {done}/{len(rows)}: {dict(stats)}")
        refresh_search(conn)
        finish_run(conn, run_id, "completed", done, dict(stats))
        telegram(f"🌐 Website check finished: {done:,} businesses checked — {stats['no_site_found']:,} no website found, "
                 f"{stats['owned'] + stats['exists']:,} have a website, {stats['ambiguous']:,} need review, {stats['incomplete']:,} will be retried.")
        return dict(stats)
    except Exception as error:
        finish_run(conn, run_id, "failed", done, dict(stats), str(error)[:1000])
        telegram(f"⚠️ Website check failed after {done:,} businesses: {str(error)[:200]}")
        raise


MAX_ATTEMPTS = 3
LEAD_VERDICTS = {"owned": "owned", "exists": "owned", "broken": "unreachable", "ambiguous": "ambiguous"}


async def run_lead_checks(conn, limit: int, concurrency: int) -> dict:
    """Check saved leads that have not been verified yet, so nobody has to keep a page open for it.
    Leads with a finding you recorded, or marked poor fit / do not contact, are left alone."""
    rows = conn.execute("""
        select b.id, b.owner_id, b.name, b.country, b.city, b.address, b.phone, b.website, b.website_status,
               b.email, catalogue.web_url, catalogue.overture_websites, catalogue.overture_socials, b.category
        from public.businesses b
        left join lateral (
            select p.web_url, p.overture_websites, p.overture_socials
            from public.places p join public.datasets d on d.id = p.dataset_id
            where p.identity = b.identity and d.status = 'active'
            order by p.web_checked_at desc nulls last, p.id limit 1
        ) catalogue on true
        where b.website_verdict = 'unchecked' and b.review_status not in ('poor_fit', 'do_not_contact')
          and not exists (select 1 from public.verification_checks v where v.business_id = b.id and v.kind = 'manual')
        order by b.discovered_at desc limit %s""", (limit,)).fetchall()
    log(f"Saved leads to check: {len(rows)}")
    if not rows:
        return {"checked": 0}
    run_id = start_run(conn, "webcheck", "saved-leads")
    stats: Counter = Counter()
    try:
        async with webcheck.Checker(concurrency=concurrency) as checker:
            for start in range(0, len(rows), 200):
                batch = rows[start:start + 200]
                results = await asyncio.gather(*(checker.check({"identity": str(r[0]), "name": r[2], "country": r[3], "city": r[4], "address": r[5],
                                                                "phone": r[6], "website": r[7], "email": r[9],
                                                                "overture_websites": [r[10], *(r[11] or [])],
                                                                "overture_socials": r[12] or [], "category": r[13]}) for r in batch))
                now = dt.datetime.now(dt.timezone.utc)
                with conn.transaction(), conn.cursor() as cursor:
                    for row, outcome in zip(batch, results):
                        if outcome["status"] == "incomplete":
                            stats["incomplete"] += 1  # left unchecked: tried again tomorrow night
                            continue
                        improvements = outcome.get("improvements") or []
                        verdict = "upgrade" if outcome["status"] == "owned" and improvements else \
                            LEAD_VERDICTS.get(outcome["status"]) or ("third_party_only" if row[8] == "third_party_only" else "no_website_found")
                        stats[verdict] += 1
                        reasoning = "Overnight check: " + (outcome["reason"] or verdict)
                        if improvements:
                            reasoning += " Basic free-builder website. Improvements: " + " ".join(improvements)
                        cursor.execute("""insert into public.verification_checks (owner_id, business_id, kind, method, url, verdict, reasoning, signals, checked_at)
                                          values (%s, %s, 'website', 'bulk_check', %s, %s, %s, %s, %s)""",
                                       (row[1], row[0], outcome["url"], verdict, reasoning[:2000], Jsonb({"improvements": improvements} if improvements else {}), now))
                        cursor.execute("""update public.businesses set website_verdict = %s, verified_website = %s, verified_at = %s
                                          where id = %s and website_verdict = 'unchecked'""",
                                       (verdict, outcome["url"] if verdict in ("owned", "ambiguous", "upgrade") else None, now, row[0]))
                log(f"Checked {min(start + 200, len(rows))}/{len(rows)} saved leads: {dict(stats)}")
        finish_run(conn, run_id, "completed", len(rows), dict(stats))
        return dict(stats)
    except Exception as error:
        finish_run(conn, run_id, "failed", 0, dict(stats), str(error)[:1000])
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--region", help="Only check this region (default: every stored region)")
    sub = parser.add_subparsers(dest="command", required=True)
    check = sub.add_parser("webcheck")
    check.add_argument("--limit", type=int, default=6000)
    check.add_argument("--max-age-days", type=int, default=75)
    check.add_argument("--concurrency", type=int, default=40)
    leads = sub.add_parser("leads", help="check saved leads that are not verified yet")
    leads.add_argument("--limit", type=int, default=300)
    leads.add_argument("--concurrency", type=int, default=30)
    args = parser.parse_args()
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    with psycopg.connect(database_url, autocommit=True) as conn:
        if args.command == "leads":
            # Safety net: saved leads missing their emails, phones or check result get them from the stored data.
            repaired = conn.execute("select public.repair_lead_evidence()").fetchone()[0]
            log(f"Repaired saved leads: {repaired}")
            asyncio.run(run_lead_checks(conn, args.limit, args.concurrency))
        else:
            asyncio.run(run_webcheck(conn, args.limit, args.max_age_days, args.concurrency, args.region))
    return 0


if __name__ == "__main__":
    sys.exit(main())
