"""The full business catalogue ("phone book") kept in a second, free Postgres database (Neon).

Supabase's free database holds 500 MB, and most of it was businesses the app can never email: the
catalogue lists every possible prospect, but only those with an email address can become leads. So:

  * the full catalogue of every import goes to the catalogue database (CATALOGUE_DATABASE_URL), and
  * the app database (Supabase) keeps only businesses with an email address, plus any business that is
    already one of the owner's leads, so every lead keeps its evidence.

The app never reads the catalogue database: nothing in the Worker or the web pages depends on it. It is
written by the nightly import and by the one-off move (scripts/move_catalogue.py).
"""
from __future__ import annotations

import os

# Columns copied from the app's places table. The catalogue keeps check and research results too, so
# a business dropped from the app database keeps what was learned about it.
ARCHIVE_COLUMNS = [
    "source", "source_id", "source_url", "identity", "name", "category", "country", "subdivision_code",
    "subdivision_name", "county_name", "city_id", "city_name", "address", "phone", "email", "website",
    "website_status", "lat", "lon", "observed_at", "overture_id", "overture_name", "overture_match",
    "overture_websites", "overture_socials", "overture_phones", "overture_emails", "overture_sources",
    "overture_status", "overture_checked_at", "web_status", "web_url", "web_reason", "web_checked_at",
    "research_status", "research_url", "research_note", "research_at", "details",
]

SCHEMA = """
create table if not exists catalogue_places (
  id bigint generated always as identity primary key,
  dataset_id uuid not null,
  region text not null,
  saved_at timestamptz not null default now(),
  source text not null,
  source_id text not null,
  source_url text not null,
  identity text not null,
  name text not null,
  category text not null,
  country text not null,
  subdivision_code text,
  subdivision_name text,
  county_name text,
  city_id text,
  city_name text,
  address text not null default '',
  phone text,
  email text,
  website text,
  website_status text not null,
  lat double precision,
  lon double precision,
  observed_at timestamptz not null,
  overture_id text,
  overture_name text,
  overture_match text,
  overture_websites text[],
  overture_socials text[],
  overture_phones text[],
  overture_emails text[],
  overture_sources text[],
  overture_status text,
  overture_checked_at timestamptz,
  web_status text,
  web_url text,
  web_reason text,
  web_checked_at timestamptz,
  research_status text,
  research_url text,
  research_note text,
  research_at timestamptz,
  has_email boolean generated always as (email is not null or coalesce(cardinality(overture_emails), 0) > 0) stored
);
alter table catalogue_places add column if not exists details jsonb;
create index if not exists catalogue_places_region on catalogue_places (region);
create index if not exists catalogue_places_dataset on catalogue_places (dataset_id);
create index if not exists catalogue_places_identity on catalogue_places (identity);
"""


def catalogue_url() -> str:
    return os.environ.get("CATALOGUE_DATABASE_URL", "").strip()


def has_email(place: dict) -> bool:
    return bool(place.get("email")) or bool(place.get("overture_emails"))


def for_app(places: list[dict], lead_identities: set[str]) -> list[dict]:
    """The businesses the app database keeps: those with an email address, and those already a lead."""
    return [place for place in places if has_email(place) or place["identity"] in lead_identities]


def lead_identities(conn, identities: list[str]) -> set[str]:
    rows = conn.execute("select distinct identity from public.businesses where identity = any(%s)", (identities,)).fetchall()
    return {row[0] for row in rows}


def ensure_schema(conn) -> None:
    conn.execute(SCHEMA)


def save_region(url: str, region: str, dataset_id, places: list[dict]) -> int:
    """Replace one region's businesses in the catalogue database, in one transaction."""
    import psycopg

    columns = [column for column in ARCHIVE_COLUMNS if any(column in place for place in places[:1])] or ARCHIVE_COLUMNS[:20]
    with psycopg.connect(url) as conn:
        ensure_schema(conn)
        conn.execute("delete from catalogue_places where region = %s", (region,))
        with conn.cursor() as cursor:
            with cursor.copy(f"copy catalogue_places (dataset_id, region, {', '.join(columns)}) from stdin") as copy:
                for place in places:
                    copy.write_row([str(dataset_id), region, *[place.get(column) for column in columns]])
        total = conn.execute("select count(*) from catalogue_places where dataset_id = %s", (str(dataset_id),)).fetchone()[0]
        conn.commit()
    return total
