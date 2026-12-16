"""Follow-ups stage 2: holidays, time zones and the permanent contact history (local test database: TEST_DATABASE_URL)."""
import datetime as dt
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import followup_prep as fp  # noqa: E402

OWNER = "dddd1111-1111-4111-8111-111111111111"


def connect():
    import psycopg
    return psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True)


def fake_sources(extra_us_day=None, uk_extra=None, broken=False):
    def fetch(url):
        if broken:
            raise OSError("network down")
        if "nager" in url:
            year, country = url.rstrip("/").split("/")[-2:]
            items = []
            if country == "US" and extra_us_day and extra_us_day.startswith(year):
                items.append({"date": extra_us_day, "name": "Test Day", "global": True, "counties": None, "types": ["Public"]})
            items.append({"date": f"{year}-01-01", "name": "New Year's Day", "global": True, "counties": None, "types": ["Public"]})
            return items
        events = [{"title": "New Year’s Day", "date": "2027-01-01"}]
        if uk_extra:
            events.append({"title": "Extra bank holiday", "date": uk_extra})
        return {"england-and-wales": {"events": events}, "scotland": {"events": []}, "northern-ireland": {"events": []}}
    return fetch


class HolidayTest(unittest.TestCase):
    def test_quiet_days_and_thanksgiving(self):
        self.assertEqual(fp.thanksgiving(2026), dt.date(2026, 11, 26))
        self.assertEqual(fp.thanksgiving(2027), dt.date(2027, 11, 25))
        us = dict((day, name) for day, name in fp.quiet_days("US", 2026))
        self.assertIn(dt.date(2026, 11, 27), us)
        self.assertIn(dt.date(2026, 12, 26), us)
        gb = [day for day, _ in fp.quiet_days("GB", 2026)]
        self.assertEqual(gb, [dt.date(2026, 12, 24), dt.date(2026, 12, 31)], "Boxing Day is already a public holiday outside the US")

    def test_holidays_cover_every_place_and_flag_disagreements(self):
        stored, coverage, disagreements = fp.build_holidays([2027], fetch=fake_sources(extra_us_day="2027-03-03", uk_extra="2027-06-07"))
        days = {(c, p, d): n for c, p, d, n, kind, sources, disputed in stored}
        self.assertIn(("US", "", dt.date(2027, 1, 1)), days, "New Year's Day 2027 (the user's example)")
        self.assertIn(("US", "US-TX", dt.date(2027, 3, 2)), days, "Texas Independence Day: a state holiday")
        self.assertNotIn(("US", "US-CA", dt.date(2027, 3, 2)), days, "not a California holiday")
        self.assertIn(("CA", "CA-ON", dt.date(2027, 2, 15)), days, "Ontario Family Day (statutory)")
        self.assertIn(("AU", "AU-NSW", dt.date(2027, 1, 26)), days, "Australia Day")
        self.assertIn(("GB", "GB-SCT", dt.date(2027, 1, 4)), days, "Scotland's 2 January holiday, moved to Monday")
        # A day only one source lists counts as a holiday, marked disputed, and is reported.
        test_day = [row for row in stored if row[2] == dt.date(2027, 3, 3) and row[0] == "US"]
        self.assertTrue(test_day and test_day[0][6], "disputed")
        self.assertTrue(any("Test Day" in line for line in disagreements))
        self.assertTrue(any(row[1] in ("GB-ENG", "GB-WLS") and row[2] == dt.date(2027, 6, 7) for row in stored))
        # Coverage: every state/province/nation (76) plus the three countries as a whole (not the UK).
        places = {(c, p) for c, p, year, sources in coverage}
        self.assertEqual(len(places), 76 + 3)
        self.assertNotIn(("GB", ""), places, "a UK lead needs its nation")
        tx = [sources for c, p, year, sources in coverage if (c, p) == ("US", "US-TX")][0]
        self.assertEqual(tx, ["holidays-lib", "nager"])

    def test_an_unreachable_cross_check_is_reported_not_fatal(self):
        stored, coverage, disagreements = fp.build_holidays([2027], fetch=fake_sources(broken=True))
        self.assertTrue(stored)
        self.assertTrue(any("could not be reached" in line for line in disagreements))

    def test_day_off_reason_in_the_database(self):
        stored, coverage, _ = fp.build_holidays([2026, 2027], fetch=fake_sources())
        with connect() as conn:
            fp.store_holidays(conn, [2026, 2027], stored, coverage)
            reason = lambda c, p, d: conn.execute("select public.day_off_reason(%s, %s, %s)", (c, p, d)).fetchone()[0]  # noqa: E731
            self.assertIn("New Year", reason("US", "US-NY", dt.date(2027, 1, 1)))
            self.assertEqual(reason("US", "US-NY", dt.date(2027, 1, 2)), "weekend")
            self.assertIsNone(reason("US", "US-NY", dt.date(2027, 1, 4)), "the user's example: Follow-up 2 moves to Monday Jan 4")
            self.assertIn("Texas Independence", reason("US", "US-TX", dt.date(2027, 3, 2)))
            self.assertIsNone(reason("US", "US-CA", dt.date(2027, 3, 2)))
            self.assertIn("quiet day", reason("US", "US-TX", dt.date(2026, 11, 27)))
            self.assertIn("Christmas Eve", reason("GB", "GB-ENG", dt.date(2026, 12, 24)))
            self.assertEqual(reason("US", "US-TX", dt.date(2031, 3, 4)), "no holiday data", "missing data: hold, never guess")
            self.assertEqual(reason("GB", "", dt.date(2027, 3, 3)), "no holiday data", "a UK lead without its nation is held")
            # Reloading replaces the same years in one go, without duplicates.
            fp.store_holidays(conn, [2026, 2027], stored, coverage)
            count = conn.execute("select count(*) from public.public_holidays where country = 'US' and subdivision = '' "
                                 "and holiday_date = '2027-01-01'").fetchone()[0]
            self.assertEqual(count, 1)


class TimeZoneTest(unittest.TestCase):
    finder = staticmethod(lambda lat, lon: "America/Denver" if lon < -104 else "America/Chicago")

    def test_decisions(self):
        decide = lambda *args: fp.decide_location(*args, self.finder)  # noqa: E731
        self.assertEqual(decide("US", "Texas", "US-TX", 31.77, -106.44, )[1:3], ("America/Denver", "confirmed"), "El Paso: Mountain time")
        self.assertEqual(decide("US", "Texas", "US-TX", 32.78, -96.80)[1:3], ("America/Chicago", "confirmed"), "Dallas: Central time")
        self.assertEqual(decide("US", "Texas", None, None, None)[2], "needs_review", "Texas has two zones and no map location")
        self.assertEqual(decide("US", "Massachusetts", None, None, None)[1:3], ("America/New_York", "confirmed"), "single-zone state")
        self.assertEqual(decide("US", "Massachusetts", None, 42.3, -71.0)[2], "needs_review", "map location outside the state's zones")
        self.assertEqual(decide("US", "Atlantis", None, None, None)[:3], (None, None, "needs_review"))
        self.assertEqual(decide("GB", "Wales", None, None, None)[:3], ("GB-WLS", "Europe/London", "confirmed"))
        # A US lead whose map record carries a Canadian province: the province is ignored, the state comes from the region.
        self.assertEqual(decide("US", "Massachusetts", "CA-ON", None, None)[:3], ("US-MA", "America/New_York", "confirmed"))

    def test_leads_in_the_database(self):
        with connect() as conn:
            conn.execute("delete from public.messages where owner_id = %s", (OWNER,))
            conn.execute("delete from public.businesses where owner_id = %s", (OWNER,))
            conn.execute("insert into auth.users (id) values (%s) on conflict do nothing", (OWNER,))
            conn.execute("insert into public.profiles (id) values (%s) on conflict do nothing", (OWNER,))
            make = lambda name, region: conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, encode(sha256(convert_to(%s, 'UTF8')), 'hex'), %s, 'US', %s, 'X', 'barber', '', 'unknown') returning id""", (OWNER, name, name, region)).fetchone()[0]  # noqa: E731
            ma, tx = make("Boston Cuts", "Massachusetts"), make("Somewhere Texas", "Texas")
            fp.run_timezones(conn, finder=self.finder)
            rows = dict(conn.execute("select id, (time_zone, location_status) from public.businesses where id in (%s, %s)", (ma, tx)).fetchall())
            self.assertEqual(rows[ma], ("America/New_York", "confirmed"))
            self.assertEqual(rows[tx], (None, "needs_review"))
            # A lead confirmed earlier with another country's province is checked again.
            conn.execute("update public.businesses set subdivision_code = 'CA-ON', time_zone = 'America/Toronto', location_status = 'confirmed' where id = %s", (ma,))
            fp.run_timezones(conn, finder=self.finder)
            fixed = conn.execute("select subdivision_code, time_zone, location_status from public.businesses where id = %s", (ma,)).fetchone()
            self.assertEqual(fixed, ("US-MA", "America/New_York", "confirmed"))
            conn.execute("delete from public.businesses where owner_id = %s", (OWNER,))


class ContactHistoryTest(unittest.TestCase):
    def test_every_send_is_remembered_for_good(self):
        import psycopg
        with connect() as conn:
            conn.execute("insert into auth.users (id) values (%s) on conflict do nothing", (OWNER,))
            conn.execute("insert into public.profiles (id) values (%s) on conflict do nothing", (OWNER,))
            conn.execute("delete from public.messages where owner_id = %s", (OWNER,))
            conn.execute("delete from public.businesses where owner_id = %s", (OWNER,))
            lead = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, '1111111111111111111111111111111111111111111111111111111111111111', 'Ace Barber Shop', 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""", (OWNER,)).fetchone()[0]
            address = f"ace{dt.datetime.now().timestamp():.0f}@acebarber.example"

            def send(to):
                message = conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
                    values (%s, %s, %s, 'Hi', 'Body text long enough', 'template') returning id""", (OWNER, lead, to)).fetchone()[0]
                conn.execute("update public.messages set status = 'approved' where id = %s", (message,))
                conn.execute("select set_config('leadhunter.send', 'on', false)")
                conn.execute("update public.messages set status = 'sent', sent_at = now() where id = %s", (message,))
                conn.execute("select set_config('leadhunter.send', '', false)")

            send(address)
            row = conn.execute("select emails_sent, business_name, name_key, city_key, recorded_from from public.contact_history "
                               "where owner_id = %s and email = %s", (OWNER, address)).fetchone()
            self.assertEqual(row, (1, "Ace Barber Shop", "acebarbershop", "dallas", "send"))
            send(address)
            self.assertEqual(conn.execute("select emails_sent from public.contact_history where owner_id = %s and email = %s",
                                          (OWNER, address)).fetchone()[0], 2, "one row per address, counting its emails")

            # Removing the lead (and its emails) leaves the history.
            conn.execute("delete from public.businesses where id = %s", (lead,))
            self.assertEqual(conn.execute("select count(*) from public.contact_history where email = %s", (address,)).fetchone()[0], 1)
            for statement in [f"delete from public.contact_history where email = '{address}'", "truncate public.contact_history",
                              f"update public.contact_history set first_contacted_at = now() where email = '{address}'",
                              f"update public.contact_history set emails_sent = 1 where email = '{address}'"]:
                with self.assertRaises(psycopg.Error, msg=statement):
                    conn.execute(statement)

            # The same business found again later (new lead, same name and city, other address) is recognised.
            again = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, '2222222222222222222222222222222222222222222222222222222222222222', 'ACE Barber-Shop', 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""", (OWNER,)).fetchone()[0]
            reason = conn.execute("select public.outreach_conflict(%s, 'owner@gmail.com', null, 'draft')", (again,)).fetchone()[0]
            self.assertIn("contact history", reason or "")
            same_company = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, '3333333333333333333333333333333333333333333333333333333333333333', 'Other Name', 'US', 'Texas', 'Austin', 'barber', '', 'unknown') returning id""", (OWNER,)).fetchone()[0]
            self.assertIn("contact history", conn.execute("select public.outreach_conflict(%s, 'info@acebarber.example', null, 'draft')",
                                                          (same_company,)).fetchone()[0] or "")
            fresh = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, '4444444444444444444444444444444444444444444444444444444444444444', 'Brand New Shop', 'US', 'Texas', 'Austin', 'barber', '', 'unknown') returning id""", (OWNER,)).fetchone()[0]
            self.assertIsNone(conn.execute("select public.outreach_conflict(%s, 'hello@brandnew.example', null, 'draft')", (fresh,)).fetchone()[0])
            conn.execute("delete from public.businesses where owner_id = %s", (OWNER,))


if __name__ == "__main__":
    unittest.main()
