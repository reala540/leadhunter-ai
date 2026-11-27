"""'Only new businesses' on Find businesses: saved, emailed or unsubscribed businesses are left out."""
import os
import unittest

OWNER = "dddd1111-1111-4111-8111-111111111111"


class NewPlacesTest(unittest.TestCase):
    def test_saved_emailed_and_unsubscribed_businesses_are_hidden(self):
        import psycopg
        with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as conn:
            conn.execute("delete from public.messages; delete from public.verification_checks; delete from public.businesses")
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            conn.execute("delete from public.suppressions where owner_id = %s", (OWNER,))
            conn.execute("alter table public.contact_history disable trigger contact_history_protect_rows")
            conn.execute("delete from public.contact_history where owner_id = %s", (OWNER,))
            conn.execute("alter table public.contact_history enable trigger contact_history_protect_rows")
            conn.execute("delete from public.profiles where id = %s", (OWNER,))
            conn.execute("delete from auth.users where id = %s", (OWNER,))
            conn.execute("insert into auth.users (id) values (%s)", (OWNER,))
            conn.execute("insert into public.profiles (id) values (%s)", (OWNER,))
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-test', 'Test', 'active', 5, 'ODbL', 'OSM', 'https://x.example') returning id""").fetchone()[0]
            places = {"saved": ("a", "saved@shop.example"), "emailed_business": ("b", "other@shop.example"),
                      "emailed_address": ("c", "Mailed@Shop.example"), "unsubscribed": ("d", " stop@shop.example"),
                      "new": ("e", "new@shop.example"), "new_no_email": ("f", "")}
            for name, (letter, email) in places.items():
                conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name,
                    address, email, website_status, observed_at, web_status, web_checked_at)
                    values (%s, 'osm_extract', %s, 'https://www.openstreetmap.org/node/1', %s, %s, 'cafe', 'US', 'Dover', '', %s, 'unknown', now(),
                    'no_site_found', now())""", (dataset, name, letter * 64, name, email))
            conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'saved', 'US', 'Delaware', 'Dover', 'cafe', '', 'unknown')""", (OWNER, "a" * 64))
            conn.execute("""insert into public.contact_history (owner_id, email, email_domain, business_identity, business_name,
                first_contacted_at, last_contacted_at, recorded_from)
                values (%s, 'someone@else.example', 'else.example', %s, 'emailed_business', now(), now(), 'send'),
                       (%s, 'mailed@shop.example', 'shop.example', null, 'emailed_address', now(), now(), 'send')""", (OWNER, "b" * 64, OWNER))
            conn.execute("insert into public.suppressions (owner_id, email, reason) values (%s, 'stop@shop.example', 'unsubscribed')", (OWNER,))

            conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (OWNER,))
            conn.execute("set role authenticated")
            try:
                fresh = sorted(row[0] for row in conn.execute("select name from public.new_places"))
                everything = conn.execute("select count(*) from public.active_places").fetchone()[0]
            finally:
                conn.execute("reset role")
                conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            self.assertEqual(fresh, ["new", "new_no_email"])
            self.assertEqual(everything, 6, "showing all businesses still lists every one")

            # Anyone not signed in as you sees nothing.
            conn.execute("set role anon")
            try:
                with self.assertRaises(psycopg.Error):
                    conn.execute("select count(*) from public.new_places")
            finally:
                conn.execute("reset role")


class SaveManyRegionsTest(unittest.TestCase):
    """Saving businesses from many regions in one request (Cloudflare allows ~50 requests per page action)."""

    def test_one_request_saves_every_region_and_counts_duplicates(self):
        import json
        import psycopg
        with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as conn:
            conn.execute("delete from public.messages; delete from public.verification_checks; delete from public.businesses")
            conn.execute("delete from public.profiles where id = %s", (OWNER,))
            conn.execute("delete from auth.users where id = %s", (OWNER,))
            conn.execute("insert into auth.users (id) values (%s)", (OWNER,))
            conn.execute("insert into public.profiles (id) values (%s)", (OWNER,))

            def record(n):
                return {"identity": f"{n:064d}", "name": f"Shop {n}", "country": "US", "region": "Texas", "city": "Dallas", "category": "cafe",
                        "address": "", "website": "", "email": "", "phone": "", "website_status": "unknown",
                        "source_url": "https://www.openstreetmap.org/node/1", "source_id": f"n{n}", "observation": f"{n:064x}"}
            groups = [{"records": [record(region * 10 + i) for i in range(3)], "total_scanned": 3, "invalid_rows": 0, "excluded_rows": 0,
                       "source_license": "OSM — ODbL", "provider_name": "osm_extract"} for region in range(30)]
            conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (OWNER,))
            try:
                first = conn.execute("select public.import_stored_groups(%s::jsonb)", (json.dumps(groups),)).fetchone()[0]
                again = conn.execute("select public.import_stored_groups(%s::jsonb)", (json.dumps(groups[:2]),)).fetchone()[0]
            finally:
                conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            self.assertEqual(len(first), 30, "30 regions in one request")
            self.assertEqual(sum(job["imported"] for job in first), 90)
            self.assertEqual([job["deduplicated"] for job in again], [3, 3], "saving again counts them as already saved")
            self.assertEqual(conn.execute("select count(*) from public.businesses where owner_id = %s", (OWNER,)).fetchone()[0], 90)
            # Only you, signed in, can save.
            with self.assertRaises(psycopg.Error):
                conn.execute("select public.import_stored_groups(%s::jsonb)", (json.dumps(groups[:1]),))


if __name__ == "__main__":
    unittest.main()
