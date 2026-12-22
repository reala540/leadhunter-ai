"""The catalogue split: every business goes to the catalogue database (Neon), the app database (Supabase)
keeps those with an email address and those already a lead.

Needs TEST_DATABASE_URL (the app database, with migrations applied) and TEST_CATALOGUE_URL (an empty database)
for the database tests.
"""
import json
import os
import subprocess
import sys
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import catalogue  # noqa: E402
import import_osm_extract as importer  # noqa: E402

OWNER = "cccc2222-2222-4222-8222-222222222222"
BOTH = os.environ.get("TEST_DATABASE_URL") and os.environ.get("TEST_CATALOGUE_URL")


def place(letter: str, email=None, overture_emails=None, name=None) -> dict:
    row = {column: None for column in importer.COLUMNS}
    row.update(source="osm", source_id=f"node/{letter}", source_url=f"https://www.openstreetmap.org/node/{ord(letter)}",
               identity=letter * 64, name=name or f"Shop {letter}", category="cafe", country="US", address="",
               website_status="unknown", observed_at="2026-12-01T00:00:00Z", email=email, overture_emails=overture_emails,
               subdivision_code="US-TX", subdivision_name="Texas", city_name="Austin",
               details=json.dumps({"cuisine": ["mexican"], "takeaway": True}) if letter in "ac" else None)
    return row


PLACES = [place("a", email="a@shop.example"), place("b", overture_emails=["b@shop.example"]), place("c"),
          place("d"), place("e", email="e@shop.example")]


class ForAppTest(unittest.TestCase):
    def test_keeps_email_and_leads_only(self):
        kept = catalogue.for_app(PLACES, {"d" * 64})
        self.assertEqual([p["identity"][0] for p in kept], ["a", "b", "d", "e"])
        self.assertTrue(catalogue.has_email({"email": "x@y.z"}))
        self.assertFalse(catalogue.has_email({"email": None, "overture_emails": []}))


@unittest.skipUnless(BOTH, "TEST_DATABASE_URL and TEST_CATALOGUE_URL not set")
class SplitTest(unittest.TestCase):
    def setUp(self):
        import psycopg
        self.app, self.archive = os.environ["TEST_DATABASE_URL"], os.environ["TEST_CATALOGUE_URL"]
        with psycopg.connect(self.app, autocommit=True) as conn:
            conn.execute("delete from public.messages; delete from public.verification_checks; delete from public.businesses")
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            conn.execute("delete from public.profiles where id = %s", (OWNER,))
            conn.execute("delete from auth.users where id = %s", (OWNER,))
            conn.execute("insert into auth.users (id) values (%s)", (OWNER,))
            conn.execute("insert into public.profiles (id) values (%s)", (OWNER,))
            # "d" has no email but is already a lead: the app keeps it.
            conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'Shop d', 'US', 'Texas', 'Austin', 'cafe', '', 'unknown')""", (OWNER, "d" * 64))
        with psycopg.connect(self.archive, autocommit=True) as conn:
            conn.execute("drop table if exists catalogue_places")
        os.environ.pop("CATALOGUE_DATABASE_URL", None)

    def tearDown(self):
        os.environ.pop("CATALOGUE_DATABASE_URL", None)

    def counts(self):
        import psycopg
        with psycopg.connect(self.app) as conn:
            app = sorted(row[0][0] for row in conn.execute("select identity from public.places"))
            search = conn.execute("select count(*) from public.place_search").fetchone()[0]
            record = conn.execute("select record_count from public.datasets where status = 'active'").fetchone()[0]
        with psycopg.connect(self.archive) as conn:
            archive = sorted(row[0][0] for row in conn.execute("select identity from catalogue_places"))
        return app, archive, search, record

    def test_import_saves_everything_to_the_catalogue_and_email_businesses_to_the_app(self):
        region = importer.REGIONS["us-texas"]
        os.environ["CATALOGUE_DATABASE_URL"] = self.archive
        self.assertEqual(importer.load(self.app, "us-texas", region, [dict(p) for p in PLACES], None, 0.5), 4)
        app, archive, search, record = self.counts()
        self.assertEqual(app, ["a", "b", "d", "e"])
        self.assertEqual(archive, ["a", "b", "c", "d", "e"])
        self.assertEqual((search, record), (4, 4))
        import psycopg
        with psycopg.connect(self.app) as conn:
            self.assertEqual(conn.execute("select details from public.places where identity = %s", ("a" * 64,)).fetchone()[0],
                             {"cuisine": ["mexican"], "takeaway": True}, "map details reach the app database")
        with psycopg.connect(self.archive) as conn:
            self.assertEqual(conn.execute("select details from catalogue_places where identity = %s", ("c" * 64,)).fetchone()[0],
                             {"cuisine": ["mexican"], "takeaway": True}, "and the catalogue database")
        # A refresh replaces the region in both databases; nothing doubles up.
        self.assertEqual(importer.load(self.app, "us-texas", region, [dict(p) for p in PLACES], None, 0.5), 4)
        app, archive, _, _ = self.counts()
        self.assertEqual((app, archive), (["a", "b", "d", "e"], ["a", "b", "c", "d", "e"]))

    def test_import_without_a_catalogue_database_keeps_everything(self):
        self.assertEqual(importer.load(self.app, "us-texas", importer.REGIONS["us-texas"], [dict(p) for p in PLACES], None, 0.5), 5)

    def move(self, *args):
        env = {**os.environ, "DATABASE_URL": self.app, "CATALOGUE_DATABASE_URL": self.archive,
               "TELEGRAM_BOT_TOKEN": "", "TELEGRAM_CHAT_ID": ""}
        return subprocess.run([sys.executable, str(ROOT / "scripts" / "move_catalogue.py"), *args], env=env,
                              capture_output=True, text=True, timeout=120)

    def test_move_copies_checks_then_trims_and_can_run_again(self):
        import psycopg
        # The live state before the move: every business in the app database, with a check result each.
        self.assertEqual(importer.load(self.app, "us-texas", importer.REGIONS["us-texas"], [dict(p) for p in PLACES], None, 0.5), 5)
        with psycopg.connect(self.app, autocommit=True) as conn:
            for letter in "abcde":
                conn.execute("""insert into public.place_checks (identity, web_status, web_checked_at) values (%s, 'no_site_found', now())""",
                             (letter * 64,))
            conn.execute("update public.places set web_status = 'no_site_found', web_reason = 'checked'")

        dry = self.move("--dry-run")
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("1 without an email", dry.stdout)
        app, archive, _, _ = self.counts()
        self.assertEqual((app, archive), (["a", "b", "c", "d", "e"], ["a", "b", "c", "d", "e"]))

        done = self.move()
        self.assertEqual(done.returncode, 0, done.stderr)
        app, archive, search, record = self.counts()
        self.assertEqual(app, ["a", "b", "d", "e"])
        self.assertEqual(archive, ["a", "b", "c", "d", "e"])
        self.assertEqual((search, record), (4, 4))
        with psycopg.connect(self.app) as conn:
            checks = sorted(row[0][0] for row in conn.execute("select identity from public.place_checks"))
        self.assertEqual(checks, ["a", "b", "d", "e"], "the removed business's check result goes too")
        with psycopg.connect(self.archive) as conn:
            kept = conn.execute("select web_status, web_reason from catalogue_places where identity = %s", ("c" * 64,)).fetchone()
        self.assertEqual(kept, ("no_site_found", "checked"), "the catalogue keeps what was learned")

        again = self.move()
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn("already in the catalogue database", again.stdout)
        app, archive, _, _ = self.counts()
        self.assertEqual((app, archive), (["a", "b", "d", "e"], ["a", "b", "c", "d", "e"]), "a second run changes nothing")

    def test_move_removes_nothing_when_a_dataset_is_missing_from_the_catalogue(self):
        import psycopg
        self.assertEqual(importer.load(self.app, "us-texas", importer.REGIONS["us-texas"], [dict(p) for p in PLACES], None, 0.5), 5)
        with psycopg.connect(self.archive, autocommit=True) as conn:
            catalogue.ensure_schema(conn)
            # A partial earlier copy under another dataset id must not count.
            conn.execute("insert into catalogue_places (dataset_id, region, source, source_id, source_url, identity, name, category, country, "
                         "website_status, observed_at) values (%s, 'us-texas', 'osm', 'x', 'x', %s, 'x', 'cafe', 'US', 'unknown', now())",
                         (str(uuid.uuid4()), "f" * 64))
        with psycopg.connect(self.app, autocommit=True) as conn:
            conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-empty', 'Empty', 'active', 0, 'ODbL', 'OSM', 'https://x.example')""")
        result = self.move()
        self.assertEqual(result.returncode, 1)
        self.assertIn("nothing removed", result.stderr)
        app, _, _, _ = self.counts()
        self.assertEqual(app, ["a", "b", "c", "d", "e"])

    def test_move_refuses_without_the_catalogue_secret(self):
        env = {**os.environ, "DATABASE_URL": self.app, "CATALOGUE_DATABASE_URL": ""}
        result = subprocess.run([sys.executable, str(ROOT / "scripts" / "move_catalogue.py")], env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("CATALOGUE_DATABASE_URL", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
