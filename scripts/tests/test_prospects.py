"""Tests for Overture matching, the bulk website check and the enrichment job."""
import asyncio
import os
import sys
import unittest
from pathlib import Path

from aiohttp import web

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import overture_match as om  # noqa: E402
import webcheck as wc  # noqa: E402

OWNED = """<html><head><title>Big C Vanity | Austin Beauty Salon</title></head><body>
<p>Visit us at 2105 Justin Lane, Austin TX</p><a href="tel:+1 512 555 0100">Call</a></body></html>"""


class MatchingTest(unittest.TestCase):
    def setUp(self):
        self.index = om.build_index([
            {"id": "o1", "name": "Big C Vanity", "lat": 30.3444, "lon": -97.7358, "phones": ["+15125550100"], "websites": ["http://Bigcvanity.com/"],
             "emails": ["Owner@BigCVanity.com", "not-an-email"],
             "socials": ["https://www.facebook.com/1"], "operating_status": "open", "sources": ["meta", "Overture"]},
            {"id": "o2", "name": "Relax Nails & Spa", "lat": 30.29764, "lon": -97.74158, "phones": [], "websites": ["https://www.facebook.com/relax"],
             "socials": [], "operating_status": "open", "sources": ["meta"]},
            {"id": "o3", "name": "Colorful Nails", "lat": 30.44686, "lon": -97.79188, "phones": [], "websites": [], "socials": [],
             "operating_status": "permanently_closed", "sources": ["BrightQuery"]},
            {"id": "o4", "name": "Totally Different Cafe", "lat": 30.29763, "lon": -97.74157, "phones": [], "websites": ["https://cafe.example"],
             "socials": [], "operating_status": "open", "sources": ["meta"]},
            {"id": "o5", "name": "Sky Nails and Spa", "lat": 30.4150, "lon": -97.6800, "phones": ["+15128339080"],
             "websites": ["http://www.whitepages.com/business/sky"], "socials": [], "operating_status": "open", "sources": ["BrightQuery"]},
        ])

    def test_matches_by_name_and_distance_and_separates_websites_from_profiles(self):
        match = om.match_place({"name": "Big C Vanity", "phone": None, "lat": 30.344401, "lon": -97.735812}, self.index)
        self.assertEqual((match["overture_id"], match["overture_match"]), ("o1", "name"))
        self.assertEqual(match["overture_websites"], ["http://Bigcvanity.com/"])
        self.assertEqual(match["overture_sources"], ["meta"], "Overture's own pipeline entries are not independent sources")
        self.assertEqual(match["overture_emails"], ["owner@bigcvanity.com"], "emails are normalised and invalid ones dropped")
        relax = om.match_place({"name": "Relax Nails & Spa", "phone": None, "lat": 30.29763, "lon": -97.741576}, self.index)
        self.assertEqual(relax["overture_websites"], [])
        self.assertEqual(relax["overture_socials"], ["https://www.facebook.com/relax"])

    def test_matches_by_phone_and_treats_directories_as_profiles(self):
        sky = om.match_place({"name": "Sky Nails", "phone": "+1-512-833-9080", "lat": 30.410883, "lon": -97.676521}, self.index)
        self.assertEqual((sky["overture_id"], sky["overture_match"]), ("o5", "phone"))
        self.assertEqual(sky["overture_websites"], [], "whitepages is a directory, not the business website")

    def test_does_not_match_different_names_or_far_places(self):
        self.assertIsNone(om.match_place({"name": "Wax N More", "phone": None, "lat": 30.29763, "lon": -97.741576}, self.index))
        self.assertIsNone(om.match_place({"name": "Big C Vanity", "phone": None, "lat": 30.36, "lon": -97.7358}, self.index))
        closed = om.match_place({"name": "Colorful Nails", "phone": None, "lat": 30.446856, "lon": -97.791878}, self.index)
        self.assertEqual(closed["overture_status"], "permanently_closed")


class WebcheckUnitTest(unittest.TestCase):
    def test_public_address_rules(self):
        for ip in ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "100.64.0.1"]:
            self.assertFalse(wc.is_public(ip), ip)
        self.assertTrue(wc.is_public("8.8.8.8"))
        for url in ["ftp://x.com", "http://127.0.0.1/", "https://u:p@x.com", "https://x.com:8080/", "http://printer.local/"]:
            self.assertIsNone(wc.safe_url(url), url)

    def test_ownership_rules_match_the_app(self):
        business = {"name": "Big C Vanity", "city": "Austin", "address": "2105 Justin Lane, 78757", "phone": "+1 512 555 0100", "country": "US"}
        page = wc.extract("https://bigcvanity.com/", 200, OWNED, "US")
        verdict, score, _ = wc.assess(business, page)
        self.assertEqual(verdict, "owned")
        self.assertGreaterEqual(score, 4)
        other = wc.extract("https://acme.example/", 200, "<title>Acme Plumbing</title><p>Plumbers in Dallas</p>", "US")
        self.assertEqual(wc.assess(business, other)[0], "unrelated")
        parked = wc.extract("https://bigcvanity.net/", 200, "<title>bigcvanity.net is for sale</title><p>Buy this domain</p>", "US")
        self.assertEqual(wc.assess(business, parked)[0], "parked")
        self.assertIn("bigcvanity.com", wc.domain_candidates("Big C Vanity", "US"))
        self.assertIn("kalologie.com", wc.domain_candidates("Kalologie Medspa", "US"))
        self.assertIn("browwow.com", wc.domain_candidates("Brow Wow! A Threading Salon", "US"))
        self.assertNotIn("nails.com", wc.domain_candidates("Nails Euphoria", "US"), "generic first words are not guessed alone")
        self.assertTrue(all("ltd" not in d for d in wc.domain_candidates("Rosie's Bakery Ltd", "GB")))


class CheckerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        async def owned(_):
            return web.Response(text=OWNED, content_type="text/html")

        async def parked(_):
            return web.Response(text="<title>For sale</title><p>This domain may be for sale. Buy this domain.</p>", content_type="text/html")

        async def robots(_):
            return web.Response(text="User-agent: *\nDisallow: /private", content_type="text/plain")

        async def private(_):
            return web.Response(text=OWNED, content_type="text/html")

        async def redirect_out(_):
            raise web.HTTPFound("http://127.0.0.1:1/admin")

        async def forbidden(_):
            return web.Response(status=403, text="Access denied")

        async def neighbour(_):
            return web.Response(text="<title>Avery Ranch Wine & Spirits</title><p>Our neighbours: nails 512 555 0100, Austin</p>"
                                     "<p>2105 Justin Lane</p>", content_type="text/html")

        app = web.Application()
        app.add_routes([web.get("/owned", owned), web.get("/parked", parked), web.get("/robots.txt", robots),
                        web.get("/private", private), web.get("/redirect", redirect_out),
                        web.get("/forbidden", forbidden), web.get("/neighbour", neighbour), web.get("/", owned)])
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]

    async def asyncTearDown(self):
        await self.runner.cleanup()

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    async def test_square_hosted_site_requires_matching_evidence(self):
        url = "https://20kcutz.square.site/"
        body = ('<meta name="generator" content="Square Online"><script>'
                '{"subdomain":"20kcutz.square.site","ops":[{"insert":"Phoenix, AZ 85044\\n(715)-821-6133"}]}</script>')
        business = {"name": "20K Cutz", "country": "US", "city": "Phoenix", "phone": "+17158216133"}
        async with wc.Checker() as checker:
            checker.resolves = lambda host: asyncio.sleep(0, result=host == "20kcutz.square.site")
            checker.fetch = lambda candidate, country: asyncio.sleep(0, result=wc.extract(candidate, 200, body, country))
            result = await checker.check(business)
            self.assertEqual((result["status"], result["url"]), ("owned", url))
            body = body.replace("821-6133", "555-0100")
            self.assertNotEqual((await checker.check(business))["status"], "owned")

    async def test_check_statuses_and_safety(self):
        original = wc.safe_url
        # Production refuses IP-literal URLs; allow the local test server's address only in this test.
        wc.safe_url = lambda value: value if value.startswith(f"http://127.0.0.1:{self.port}") else original(value)
        try:
            async with wc.Checker(allow_private=True) as checker:
                checker.resolves = lambda host: asyncio.sleep(0, result=False)
                business = {"name": "Big C Vanity", "city": "Austin", "address": "2105 Justin Lane", "phone": "+15125550100", "country": "US"}
                owned = await checker.check({**business, "overture_websites": [self.url("/owned")]})
                self.assertEqual(owned["status"], "owned")
                broken = await checker.check({**business, "website": self.url("/parked")})
                self.assertEqual(broken["status"], "broken")
                blocked = await checker.check({**business, "website": self.url("/private")})
                self.assertEqual(blocked["status"], "exists", "robots.txt disallows /private: the page is not read, but the site exists")
                self.assertNotIn("Big C Vanity | Austin", str(blocked["signals"]), "the disallowed page was not fetched")
                nothing = await checker.check(business)
                self.assertEqual(nothing["status"], "no_site_found")
                blocked_bot = await checker.check({**business, "overture_websites": [self.url("/forbidden")]})
                self.assertEqual(blocked_bot["status"], "exists", "a listed site that answers 403 still exists")
                deep = await checker.check({**business, "website": self.url("/old/location/page")})
                self.assertEqual(deep["status"], "owned", "a dead deep link falls back to the home page")
                wrong = await checker.check({**business, "overture_websites": [self.url("/neighbour")]})
                self.assertNotEqual(wrong["status"], "owned", "a neighbour's page listing our phone and address is not our site")
            async with wc.Checker(allow_private=False) as strict:
                strict.resolves = lambda host: asyncio.sleep(0, result=False)
                refused = await strict.check({**business, "website": self.url("/owned")})
                self.assertEqual(refused["status"], "broken", "a host resolving to a private address is never contacted")
                self.assertIn("Blocked non-public address", str(refused["signals"]))
        finally:
            wc.safe_url = original


class IncompleteAndUpgradeTest(unittest.TestCase):
    def test_queue_time_never_causes_a_timeout_and_timeouts_are_incomplete(self):
        import webcheck as wc

        async def run():
            checker = wc.Checker(concurrency=2)

            async def slow(business):
                await asyncio.sleep(0.2)
                return {"status": "no_site_found", "url": None, "reason": "", "signals": {}}
            checker._check = slow
            # 8 businesses, 2 at a time, 0.3 s limit each: all finish because waiting does not count.
            results = await asyncio.gather(*(checker.check({"name": str(i)}, deadline=0.3) for i in range(8)))
            self.assertEqual({r["status"] for r in results}, {"no_site_found"})

            async def stuck(business):
                await asyncio.sleep(1)
            checker._check = stuck
            timed_out = await checker.check({"name": "x"}, deadline=0.05)
            self.assertEqual(timed_out["status"], "incomplete")
            self.assertIn("retried automatically", timed_out["reason"])
        asyncio.run(run())

    def test_upgrade_improvements_are_specific_and_only_when_the_page_lacks_them(self):
        import webcheck as wc
        filler = "<p>" + "Welcome to our salon in Phoenix. " * 80 + "</p>"
        bare = wc.extract("https://shop.square.site/", 200, "<html><head><title>Shop</title></head><body>" + filler + "</body></html>", "US")
        found = wc.site_improvements(bare, "hairdresser")
        self.assertEqual(len(found), 5)
        self.assertTrue(any("book an appointment" in item for item in found))
        complete = wc.extract("https://shop.square.site/", 200, '<html><head><meta name="viewport" content="width=device-width"></head><body>'
                              + filler + '<a href="tel:+16025550100">Call</a> Book now. Services and prices. Hours: Mon-Fri 9-5</body></html>', "US")
        self.assertEqual(wc.site_improvements(complete, "hairdresser"), [])
        self.assertNotIn("Customers can't book an appointment online.", wc.site_improvements(bare, "electrician"), "booking only where customers book")
        tiny = wc.extract("https://shop.square.site/", 200, "<html><body>Hi</body></html>", "US")
        self.assertEqual(wc.site_improvements(tiny, "hairdresser"), [], "never pitch on a page too thin to judge")


@unittest.skipUnless(os.environ.get("TEST_DATABASE_URL"), "TEST_DATABASE_URL not set")
class EnrichmentDatabaseTest(unittest.TestCase):
    def test_import_keeps_prospects_checks_update_them_and_remembered_websites_stay_out(self):
        import psycopg
        import enrich_places
        import import_osm_extract as importer
        from test_import_osm_extract import build_osm, fake_overture
        import tempfile

        url = os.environ["TEST_DATABASE_URL"]
        region = importer.REGIONS["us-texas"]

        def import_once():
            with tempfile.TemporaryDirectory() as tmp:
                pbf = Path(tmp) / "f.osm.pbf"
                build_osm(pbf)
                features = importer.filter_and_export(pbf, Path(tmp))
                stats = importer.Counter()
                step = importer.overture_step(region, "2026-11-18.0", 100, stats, loader=lambda *args: iter(fake_overture()))
                places, stats2 = importer.build_places(features, region, "2026-11-18T00:00:00Z", step)
                kept = importer.possible_prospects(places, stats)
                return importer.load(url, "us-texas", region, kept, None, 0.5, stats2["places"] - stats2["overture_added"], True)

        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("delete from public.place_checks; delete from public.enrichment_runs; delete from public.datasets")
        self.assertEqual(import_once(), 3)

        class FakeChecker:
            def __init__(self, **_): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *_): return None
            async def check(self, business):
                status = "owned" if business["name"] == "Rural Diner" else "no_site_found"
                return {"status": status, "url": None, "reason": "fixture", "signals": {"x": 1}}

        original = enrich_places.webcheck.Checker
        enrich_places.webcheck.Checker = FakeChecker
        try:
            with psycopg.connect(url, autocommit=True) as conn:
                order = conn.execute("select name from public.place_search order by web_checked_at nulls first, contact_rank, identity").fetchall()
                self.assertEqual(order[0][0], "Glow Nails", "businesses with an email are checked first")
                self.assertEqual(asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4)), {"owned": 1, "no_site_found": 2})
                rows = dict(conn.execute("select name, prospect_status from public.place_search").fetchall())
                self.assertEqual(rows, {"Rural Diner": "has_website", "Building Cafe": "likely_prospect", "Glow Nails": "social_only"})
                counts = dict(conn.execute("select prospect_status, places from public.place_status_counts").fetchall())
                self.assertEqual(counts["has_website"], 1, "summary counts are refreshed after a check run")
                self.assertEqual(asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4)), {"checked": 0}, "fresh checks are not repeated")
        finally:
            enrich_places.webcheck.Checker = original

        self.assertEqual(import_once(), 2, "a business found to have a website is not imported again")
        with psycopg.connect(url, autocommit=True) as conn:
            rows = dict(conn.execute("select name, prospect_status from public.place_search").fetchall())
            self.assertEqual(rows, {"Building Cafe": "likely_prospect", "Glow Nails": "social_only"}, "earlier check results are kept")
            memory = conn.execute("select web_status, web_signals from public.place_checks where web_status = 'owned'").fetchall()
            self.assertEqual(memory, [("owned", None)], "only a slim memory of the dropped business remains")


@unittest.skipUnless(os.environ.get("TEST_DATABASE_URL"), "TEST_DATABASE_URL not set")
class RetryAndUpgradeDatabaseTest(unittest.TestCase):
    def test_incomplete_checks_retry_and_upgrade_leads_are_kept(self):
        import psycopg
        import enrich_places
        import import_osm_extract as importer
        from test_import_osm_extract import build_osm, fake_overture
        import tempfile

        url = os.environ["TEST_DATABASE_URL"]
        region = importer.REGIONS["us-texas"]

        def import_once():
            with tempfile.TemporaryDirectory() as tmp:
                pbf = Path(tmp) / "f.osm.pbf"
                build_osm(pbf)
                features = importer.filter_and_export(pbf, Path(tmp))
                stats = importer.Counter()
                step = importer.overture_step(region, "2026-11-18.0", 100, stats, loader=lambda *args: iter(fake_overture()))
                places, stats2 = importer.build_places(features, region, "2026-11-18T00:00:00Z", step)
                return importer.load(url, "us-texas", region, importer.possible_prospects(places, stats), None, 0.5,
                                     stats2["places"] - stats2["overture_added"], True)

        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("delete from public.place_checks")
            conn.execute("delete from public.enrichment_runs")
            conn.execute("delete from public.datasets")
        import_once()
        outcomes = {
            "Building Cafe": {"status": "incomplete", "url": None, "reason": "did not finish", "signals": {}, "improvements": []},
            "Glow Nails": {"status": "owned", "url": "https://glow.square.site/", "reason": "Found", "signals": {},
                           "improvements": ["There's no tap-to-call button for visitors on a phone."]},
            "Rural Diner": {"status": "no_site_found", "url": None, "reason": "none", "signals": {}, "improvements": []},
        }
        calls = []

        class FakeChecker:
            def __init__(self, **_): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *_): return None
            async def check(self, business):
                calls.append(business["name"])
                return outcomes[business["name"]]

        original = enrich_places.webcheck.Checker
        enrich_places.webcheck.Checker = FakeChecker
        try:
            with psycopg.connect(url, autocommit=True) as conn:
                asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4))
                rows = dict(conn.execute("select name, prospect_status from public.places").fetchall())
                self.assertEqual(rows, {"Building Cafe": "check_incomplete", "Glow Nails": "website_upgrade", "Rural Diner": "likely_prospect"})
                calls.clear()
                self.assertEqual(asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4)), {"checked": 0}, "not retried within 6 hours")
                for attempt in (2, 3):
                    conn.execute("update public.places set web_checked_at = now() - interval '7 hours' where name = 'Building Cafe'")
                    asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4))
                self.assertEqual(calls, ["Building Cafe", "Building Cafe"], "only the incomplete check is retried")
                self.assertEqual(conn.execute("select web_attempts from public.places where name = 'Building Cafe'").fetchone()[0], 3)
                conn.execute("update public.places set web_checked_at = now() - interval '7 hours' where name = 'Building Cafe'")
                self.assertEqual(asyncio.run(enrich_places.run_webcheck(conn, 100, 75, 4)), {"checked": 0}, "stops after three attempts")
                counts = dict(conn.execute("select prospect_status, places from public.place_status_counts").fetchall())
                self.assertEqual(counts.get("needs_review"), None, "timeouts never land in Needs review")
        finally:
            enrich_places.webcheck.Checker = original
        import_once()
        with psycopg.connect(url, autocommit=True) as conn:
            self.assertEqual(conn.execute("select prospect_status from public.places where name = 'Glow Nails'").fetchone()[0], "website_upgrade",
                             "an upgrade lead survives the next import")


@unittest.skipUnless(os.environ.get("TEST_DATABASE_URL"), "TEST_DATABASE_URL not set")
class SavedLeadCheckTest(unittest.TestCase):
    def test_overnight_check_of_saved_leads(self):
        import psycopg
        import enrich_places

        url = os.environ["TEST_DATABASE_URL"]
        owner = "aaaa1111-1111-4111-8111-111111111111"
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("delete from public.businesses")
            conn.execute("delete from public.profiles")
            conn.execute("delete from auth.users where id = %s", (owner,))
            conn.execute("insert into auth.users (id) values (%s)", (owner,))
            conn.execute("insert into public.profiles (id) values (%s)", (owner,))
            ids = {}
            for name, review, website_status in [("Has Site", "new", "unknown"), ("No Site", "new", "unknown"), ("Social", "new", "third_party_only"),
                                                 ("Skip Me", "do_not_contact", "unknown"), ("Researched", "new", "unknown")]:
                ids[name] = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                    values (%s, md5(%s) || md5(%s), %s, 'US', 'Texas', 'Austin', 'cafe', '', %s) returning id""", (owner, name, name, name, website_status)).fetchone()[0]
                conn.execute("update public.businesses set review_status = %s where id = %s", (review, ids[name]))
            conn.execute("""insert into public.verification_checks (owner_id, business_id, kind, method, verdict, reasoning)
                            values (%s, %s, 'manual', 'manual', 'no_official_found', 'x')""", (owner, ids["Researched"]))

            class FakeChecker:
                def __init__(self, **_): pass
                async def __aenter__(self): return self
                async def __aexit__(self, *_): return None
                async def check(self, business):
                    owned = business["name"] == "Has Site"
                    return {"status": "owned" if owned else "no_site_found", "url": "https://hassite.example/" if owned else None, "reason": "fixture", "signals": {}}

            original = enrich_places.webcheck.Checker
            enrich_places.webcheck.Checker = FakeChecker
            try:
                stats = asyncio.run(enrich_places.run_lead_checks(conn, 100, 4))
            finally:
                enrich_places.webcheck.Checker = original
            self.assertEqual(stats, {"owned": 1, "no_website_found": 1, "third_party_only": 1})
            verdicts = dict(conn.execute("select name, website_verdict from public.businesses").fetchall())
            self.assertEqual(verdicts, {"Has Site": "owned", "No Site": "no_website_found", "Social": "third_party_only",
                                        "Skip Me": "unchecked", "Researched": "unchecked"})
            self.assertEqual(conn.execute("select verified_website from public.businesses where name = 'Has Site'").fetchone()[0], "https://hassite.example/")
            self.assertEqual(asyncio.run(enrich_places.run_lead_checks(conn, 100, 4)), {"checked": 0}, "checked leads are not repeated")


if __name__ == "__main__":
    unittest.main(verbosity=2)
