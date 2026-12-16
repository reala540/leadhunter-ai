"""Follow-ups, stage 2: the facts follow-ups are scheduled by. Runs on GitHub Actions (no time limit), never sends email.

  holidays   Public holidays for the US, UK, Canada and Australia by state/province/nation, for this year and the next
             two, from the `holidays` library; cross-checked against Nager.Date and (for the UK) the government's
             official bank-holiday list. Where sources disagree the day counts as a holiday (skipping a day is harmless)
             and you are told on Telegram. Your quiet days are added. Replaces the stored years in one transaction, so
             a failed run leaves the previous data in place.
  timezones  Confirms each saved lead's state/province and time zone: from its map location (checked against the
             zones used in its state), or from its state alone when the state has a single zone. Anything else is
             marked "needs_review" (its follow-ups wait) and you are told on Telegram.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from notify import telegram  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PLACES: dict[str, dict] = {key: value for key, value in json.loads((ROOT / "data" / "subdivision_zones.json").read_text()).items()
                           if not key.startswith("_")}
COUNTRIES = ("US", "GB", "CA", "AU")
# The `holidays` library names the UK nations ENG/WLS/SCT/NIR, like the app; the UK government's list groups them.
GOV_UK_DIVISIONS = {"england-and-wales": ("GB-ENG", "GB-WLS"), "scotland": ("GB-SCT",), "northern-ireland": ("GB-NIR",)}


def log(message: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {message}", flush=True)


def fetch_json(url: str):
    request = urllib.request.Request(url, headers={"User-Agent": "LeadHunterAI-holidays/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode())


def subdivisions(country: str) -> list[str]:
    return sorted(code for code in PLACES if code.startswith(country + "-"))


def thanksgiving(year: int) -> dt.date:
    november = dt.date(year, 11, 1)
    return november + dt.timedelta(days=(3 - november.weekday()) % 7 + 21)


def quiet_days(country: str, year: int) -> list[tuple[dt.date, str]]:
    """Your quiet days: no follow-ups on Christmas Eve and New Year's Eve, and in the US on Dec 26 and the day after
    Thanksgiving (Boxing Day is already a public holiday in the UK, Canada and Australia)."""
    days = [(dt.date(year, 12, 24), "Christmas Eve (quiet day)"), (dt.date(year, 12, 31), "New Year's Eve (quiet day)")]
    if country == "US":
        days += [(dt.date(year, 12, 26), "Day after Christmas (quiet day)"), (thanksgiving(year) + dt.timedelta(days=1), "Day after Thanksgiving (quiet day)")]
    return days


def library_holidays(country: str, subdivision: str, year: int) -> dict[dt.date, str]:
    import holidays
    code = subdivision.split("-", 1)[1] if subdivision else None
    calendar = holidays.country_holidays("GB" if country == "GB" else country, subdiv=code, years=year)
    return {day: name for day, name in sorted(calendar.items())}


def build_holidays(years: list[int], fetch=fetch_json) -> tuple[list[tuple], list[tuple], list[str]]:
    """Rows to store, coverage rows, and disagreements between sources. Pure apart from `fetch`, so it can be tested."""
    rows: dict[tuple, dict] = {}
    coverage: list[tuple] = []
    disagreements: list[str] = []

    def add(country: str, subdivision: str, day: dt.date, name: str, kind: str, source: str, disputed: bool = False):
        key = (country, subdivision, day, name)
        row = rows.setdefault(key, {"kind": kind, "sources": set(), "disputed": False})
        row["sources"].add(source)
        row["disputed"] = row["disputed"] or disputed

    for country in COUNTRIES:
        for year in years:
            # The library: the whole country ('') and every state/province/nation.
            national = library_holidays(country, "", year) if country != "GB" else {}
            for day, name in national.items():
                add(country, "", day, name, "public", "holidays-lib")
            by_place = {subdivision: library_holidays(country, subdivision, year) for subdivision in subdivisions(country)}
            for subdivision, days in by_place.items():
                for day, name in days.items():
                    add(country, subdivision, day, name, "public", "holidays-lib")
            sources = {place: {"holidays-lib"} for place in ["", *by_place]}

            # Nager.Date: national holidays (global) and regional ones (counties like "US-TX").
            try:
                nager = fetch(f"https://date.nager.at/api/v3/PublicHolidays/{year}/{country}")
                for place in sources:
                    sources[place].add("nager")  # its nationwide holidays apply to every state/province
                for item in nager:
                    if "Public" not in (item.get("types") or ["Public"]):
                        continue
                    day = dt.date.fromisoformat(item["date"])
                    places = [""] if item.get("global", True) else [code for code in (item.get("counties") or []) if code in by_place]
                    for place in places:
                        known = national if place == "" else by_place[place]
                        if country == "GB" and place == "":
                            known = {d: n for days in by_place.values() for d, n in days.items()}
                        if day not in known and not (place and day in national):
                            disagreements.append(f"{country}{(' ' + place) if place else ''} {day}: Nager.Date lists "
                                                 f"\"{item.get('name')}\", the holidays library does not")
                            add(country, place, day, item.get("name") or "Holiday", "public", "nager", disputed=True)
            except Exception as error:  # noqa: BLE001 - a cross-check that cannot be reached is reported, not fatal
                disagreements.append(f"{country} {year}: Nager.Date could not be reached ({str(error)[:80]})")

            if country == "GB":
                # The UK government's official list, per nation.
                try:
                    official = fetch("https://www.gov.uk/bank-holidays.json")
                    for division, places in GOV_UK_DIVISIONS.items():
                        for event in official.get(division, {}).get("events", []):
                            day = dt.date.fromisoformat(event["date"])
                            if day.year != year:
                                continue
                            for place in places:
                                if day not in by_place[place]:
                                    disagreements.append(f"{place} {day}: the UK government lists \"{event.get('title')}\", the holidays library does not")
                                    add(country, place, day, event.get("title") or "Bank holiday", "public", "gov.uk", disputed=True)
                                sources[place].add("gov.uk")
                except Exception as error:  # noqa: BLE001
                    disagreements.append(f"GB {year}: the UK government's list could not be reached ({str(error)[:80]})")

            for day, name in quiet_days(country, year):
                add(country, "", day, name, "quiet", "your quiet days")
            for place, used in sources.items():
                if country == "GB" and place == "":
                    continue  # UK holidays differ by nation: a UK lead needs its nation
                coverage.append((country, place, year, sorted(used)))

    stored = [(country, place, day, name, row["kind"], sorted(row["sources"]), row["disputed"])
              for (country, place, day, name), row in rows.items()]
    return stored, coverage, disagreements


def store_holidays(conn, years: list[int], stored: list[tuple], coverage: list[tuple]) -> None:
    with conn.transaction():
        conn.execute("delete from public.public_holidays where extract(year from holiday_date)::integer = any(%s)", (years,))
        conn.execute("delete from public.holiday_coverage where year = any(%s)", (years,))
        with conn.cursor() as cursor:
            cursor.executemany("""insert into public.public_holidays (country, subdivision, holiday_date, name, kind, sources, disputed)
                                  values (%s, %s, %s, %s, %s, %s, %s)""", stored)
            cursor.executemany("insert into public.holiday_coverage (country, subdivision, year, sources) values (%s, %s, %s, %s)", coverage)


def run_holidays(conn, years: list[int]) -> dict:
    stored, coverage, disagreements = build_holidays(years)
    store_holidays(conn, years, stored, coverage)
    summary = {"years": years, "holidays": len(stored), "places_covered": len(coverage), "disagreements": len(disagreements)}
    log(f"Holidays stored: {summary}")
    for line in disagreements[:40]:
        log("  " + line)
    if disagreements:
        telegram("📅 Holidays updated for follow-ups. Sources disagreed on " + str(len(disagreements)) + " day(s); those days are treated as "
                 "holidays (no follow-ups sent).\n" + "\n".join(disagreements[:10]))
    return summary


# ---------- Time zones ----------

def decide_location(country: str, region: str, place_code: str | None, lat: float | None, lon: float | None, finder) -> tuple:
    """(subdivision_code, time_zone, status, note) for one lead. Pure apart from `finder`, so it can be tested."""
    # The map record's code counts only when it belongs to the lead's country: a business near a border can carry the
    # neighbouring country's province (a New York lead was once given CA-ON and held for want of Canadian-US holidays).
    code = place_code if place_code in PLACES and place_code.startswith(f"{country}-") else None
    if code is None:
        wanted = (region or "").strip().lower()
        code = next((key for key, place in PLACES.items() if key.startswith(country + "-") and place["name"].lower() == wanted), None)
    if code is None:
        return None, None, "needs_review", f"The state/province of this lead is unknown ({region or 'blank'}), so its local time and holidays cannot be confirmed."
    place = PLACES[code]
    zones = place["zones"]
    if lat is not None and lon is not None:
        zone = finder(lat, lon)
        if zone in zones:
            return code, zone, "confirmed", f"From its map location ({zone})."
        if zone:
            return code, None, "needs_review", f"Its map location is in {zone}, which is not a time zone of {place['name']}. Check the address."
    if len(zones) == 1:
        return code, zones[0], "confirmed", f"{place['name']} has a single time zone ({zones[0]})."
    return code, None, "needs_review", (f"{place['name']} has more than one time zone ({', '.join(zones[:3])}…) and this lead has no map location. "
                                        "Set its time zone.")


def run_timezones(conn, finder=None) -> dict:
    if finder is None:
        from timezonefinder import TimezoneFinder
        tf = TimezoneFinder(in_memory=True)
        finder = lambda lat, lon: tf.timezone_at(lat=lat, lng=lon)  # noqa: E731
    leads = conn.execute("""
        select b.id, b.country, b.region, p.subdivision_code, p.lat, p.lon
        from public.businesses b
        left join lateral (select subdivision_code, lat, lon from public.places where identity = b.identity limit 1) p on true
        where b.location_status is distinct from 'confirmed' or b.time_zone is null
           or b.subdivision_code not like b.country || '-%'""").fetchall()
    counts: dict[str, int] = defaultdict(int)
    newly_needs_review = []
    for lead_id, country, region, place_code, lat, lon in leads:
        code, zone, status, note = decide_location(country, region, place_code, lat, lon, finder)
        previous = conn.execute("select location_status from public.businesses where id = %s", (lead_id,)).fetchone()[0]
        conn.execute("""update public.businesses set subdivision_code = %s, time_zone = %s, location_status = %s, location_note = %s,
                        location_checked_at = now() where id = %s""", (code, zone, status, note, lead_id))
        counts[status] += 1
        if status == "needs_review" and previous != "needs_review":
            newly_needs_review.append(lead_id)
    summary = {"checked": len(leads), **counts}
    log(f"Time zones: {summary}")
    if newly_needs_review:
        telegram(f"🕒 {len(newly_needs_review)} lead(s) need their location checked before any follow-up can be scheduled "
                 "(their state or time zone could not be confirmed). Their follow-ups wait until you confirm them in LeadHunter.")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("task", choices=["holidays", "timezones", "all"])
    args = parser.parse_args()
    import psycopg
    this_year = dt.date.today().year
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        if args.task in ("holidays", "all"):
            run_holidays(conn, [this_year, this_year + 1, this_year + 2])
        if args.task in ("timezones", "all"):
            run_timezones(conn)


if __name__ == "__main__":
    main()
