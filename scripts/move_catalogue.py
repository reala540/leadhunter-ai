#!/usr/bin/env python3
"""One-off: move the business catalogue out of the app database (Supabase) into the catalogue database (Neon).

Steps, each safe to run again:
  1. Copy every active dataset's businesses (with their check and research results) to the catalogue database,
     unless that dataset is already there.
  2. Check every active dataset is in the catalogue database with at least as many businesses as the app holds.
     Nothing is removed unless every dataset checks out.
  3. Remove from the app database the businesses without an email address that are not leads, drop the check
     results nothing refers to any more, correct the record counts and rebuild the search views.
  4. VACUUM FULL the two tables so the space really goes back (a plain delete keeps the file size).

Usage:
  DATABASE_URL=<Supabase session pooler> CATALOGUE_DATABASE_URL=<Neon> python scripts/move_catalogue.py [--dry-run]

The import workflow runs it before each import, so the move happens by itself once the CATALOGUE_DATABASE_URL
secret exists; after that it finds nothing to move and stops after a few quick checks.
"""
from __future__ import annotations

import argparse
import os
import sys

import catalogue

REMOVABLE = """not p.has_email
  and not exists (select 1 from public.businesses b where b.identity = p.identity)
  and p.dataset_id = any(%s)"""


def log(message: str) -> None:
    print(message, flush=True)


def size(conn) -> int:
    return conn.execute("select pg_database_size(current_database())").fetchone()[0]


def main() -> int:
    import psycopg

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dry-run", action="store_true", help="Copy and check, but remove nothing from the app database")
    args = parser.parse_args()
    app_url = os.environ.get("DATABASE_URL", "").strip()
    archive_url = catalogue.catalogue_url()
    if not app_url or not archive_url:
        print("::error::DATABASE_URL and CATALOGUE_DATABASE_URL must both be set (add the CATALOGUE_DATABASE_URL secret).",
              file=sys.stderr)
        return 2
    columns = ", ".join(catalogue.ARCHIVE_COLUMNS)
    with psycopg.connect(app_url, autocommit=True) as app, psycopg.connect(archive_url, autocommit=True) as archive:
        app.execute("set statement_timeout = 0")
        catalogue.ensure_schema(archive)
        before = size(app)
        log(f"App database size before: {before / 2**20:.0f} MB")
        # The nightly import writes places too; hold its lock for the whole move.
        app.execute("select pg_advisory_lock(hashtext('leadhunter.catalogue_import'))")
        try:
            datasets = app.execute("select id, region from public.datasets where status = 'active' order by region").fetchall()
            for dataset_id, region in datasets:
                held = archive.execute("select count(*) from catalogue_places where dataset_id = %s", (dataset_id,)).fetchone()[0]
                if held:
                    log(f"{region}: already in the catalogue database ({held:,})")
                    continue
                with archive.transaction():
                    archive.execute("delete from catalogue_places where region = %s", (region,))
                    with app.cursor().copy(f"copy (select %s::uuid, %s, {columns} from public.places where dataset_id = %s) to stdout",
                                           (dataset_id, region, dataset_id)) as out, \
                            archive.cursor().copy(f"copy catalogue_places (dataset_id, region, {columns}) from stdin") as into:
                        for chunk in out:
                            into.write(chunk)
                copied = archive.execute("select count(*) from catalogue_places where dataset_id = %s", (dataset_id,)).fetchone()[0]
                log(f"{region}: copied {copied:,}")

            # 2. Every active dataset must be fully in the catalogue database.
            missing = []
            for dataset_id, region in datasets:
                held = archive.execute("select count(*) from catalogue_places where dataset_id = %s", (dataset_id,)).fetchone()[0]
                here = app.execute("select count(*) from public.places where dataset_id = %s", (dataset_id,)).fetchone()[0]
                if held < here or held == 0:
                    missing.append(f"{region} ({held} of {here})")
            if missing:
                print("::error::Not every dataset reached the catalogue database; nothing removed: " + ", ".join(missing), file=sys.stderr)
                return 1
            ids = [dataset_id for dataset_id, _ in datasets]
            total = archive.execute("select count(*), count(*) filter (where has_email) from catalogue_places").fetchone()
            removable = app.execute(f"select count(*) from public.places p where {REMOVABLE}", (ids,)).fetchone()[0]
            log(f"Catalogue database holds {total[0]:,} businesses ({total[1]:,} with an email). "
                f"{removable:,} without an email (and not leads) can leave the app database.")
            if args.dry_run:
                log("Dry run: nothing removed")
                return 0
            if not removable:
                log("Nothing left to move: the app database already keeps only businesses with an email address")
                return 0

            # 3. Trim the app database.
            with app.transaction():
                removed = app.execute(f"delete from public.places p where {REMOVABLE}", (ids,)).rowcount
                app.execute("""update public.datasets d set record_count = (select count(*) from public.places p where p.dataset_id = d.id)
                               where d.status = 'active'""")
                app.execute("select public.prune_place_checks()")
                app.execute("select public.refresh_place_search()")
            log(f"Removed {removed:,} businesses from the app database")
        finally:
            app.execute("select pg_advisory_unlock(hashtext('leadhunter.catalogue_import'))")

        # 4. Give the space back.
        for table in ("public.places", "public.place_checks"):
            app.execute(f"vacuum (full, analyze) {table}")
        after = size(app)
        log(f"App database size after: {after / 2**20:.0f} MB (was {before / 2**20:.0f} MB)")
        try:
            from notify import telegram
            telegram(f"📦 Business catalogue moved: {total[0]:,} businesses are now kept in the catalogue database. "
                     f"The app database went from {before / 2**20:.0f} MB to {after / 2**20:.0f} MB and keeps the "
                     f"{total[1]:,} with an email address.")
        except Exception as error:  # a notice must not fail the move
            log(f"Telegram notice not sent: {error}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
