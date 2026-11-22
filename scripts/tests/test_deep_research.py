"""Tests for deep research: search terms, the final decision, a full research pass with fake AI models, and saving."""
import asyncio
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import deep_research as dr  # noqa: E402
import webcheck as wc  # noqa: E402

BUSINESS = {"name": "37HRD", "category": "photographer", "address": "", "city": "Cardiff", "region": "Wales", "country": "GB",
            "phone": "+44 29 2000 0000", "email": "37hrd@matthewsnetmedia.co.uk", "identity": "a" * 64}


class TermsAndDecisionTest(unittest.TestCase):
    def test_search_terms_use_every_detail(self):
        first, second = dr.search_terms(BUSINESS)
        self.assertIn('"37HRD" Cardiff photographer website', first)
        self.assertIn('"37hrd@matthewsnetmedia.co.uk"', second)
        self.assertIn("matthewsnetmedia.co.uk", second, "the email's own domain is searched too")
        self.assertTrue(any("+44 29 2000 0000" in term for term in second))

    def test_free_mail_domains_are_not_websites(self):
        self.assertIsNone(dr.email_domain("joe@gmail.com"))
        self.assertIsNone(dr.email_domain("x@btinternet.com"))
        self.assertEqual(dr.email_domain("info@afantavern.co.uk"), "afantavern.co.uk")

    def test_decision(self):
        owned = {"url": "https://a.example/", "verdict": "owned", "reason": "The listed telephone number appears on the site."}
        maybe = {"url": "https://b.example/", "verdict": "ambiguous", "reason": "name only", "claimed": True}
        other = {"url": "https://c.example/", "verdict": "unrelated", "reason": "", "claimed": True}
        self.assertEqual(dr.decide([other, owned], {})[0:2], ("website", "https://a.example/"))
        agree = {"https://c.example/": [("Cloudflare x", "own"), ("OpenRouter", "own"), ("Gemini", "unsure")]}
        self.assertNotEqual(dr.decide([other], agree)[0], "website", "AI votes alone do not confirm a page that never names the business")
        self.assertEqual(dr.decide([{**other, "named": True}], agree)[0], "website", "two judges agree on a site named after the business")
        split = {"https://c.example/": [("Cloudflare x", "own"), ("OpenRouter", "own"), ("Gemini", "not_own")]}
        self.assertEqual(dr.decide([other], split)[0], "unsure", "a disagreement leaves it for a person")
        self.assertEqual(dr.decide([maybe], {})[0], "unsure")
        rejected = {"https://b.example/": [("Cloudflare x", "not_own"), ("OpenRouter", "unsure"), ("Gemini", "not_own")]}
        self.assertEqual(dr.decide([maybe], rejected)[0], "none", "a site judges reject is dropped")
        one_no = {"https://b.example/": [("Cloudflare x", "not_own"), ("OpenRouter", "unsure")]}
        self.assertEqual(dr.decide([maybe], one_no)[0], "none", "one 'not theirs' and no 'theirs' drops it")
        status, url, note = dr.decide([], {})
        self.assertEqual((status, url), ("none", None))
        self.assertIn("No official website found in this search", note)
        self.assertEqual(dr.decide([other], {"https://c.example/": [("OpenRouter", "not_own")]})[0], "none")
        missing = {"url": "https://guess.example", "verdict": "unreachable", "reason": "HTTP 404", "claimed": True}
        self.assertEqual(dr.decide([missing], {})[0], "none", "a suggested site that does not exist is a guess")
        walled = {"url": "https://walled.example", "verdict": "unreachable", "reason": "HTTP 403", "claimed": True}
        self.assertEqual(dr.decide([walled], {})[0], "unsure", "a real site that blocks checks needs a look")


class FakeModels:
    def __init__(self, answers, votes=None, suggestions=None, can_search=True):
        self.answers, self.votes, self.calls = list(answers), votes or {}, []
        self.searchers = [("key", "gemini-flash-lite-latest")] if can_search else []
        self.suggestions = suggestions or []

    def thinkers(self):
        return 1

    async def suggest(self, business):
        return self.suggestions

    async def google(self, business, terms, avoid):
        self.calls.append(terms)
        return self.answers.pop(0) if self.answers else None

    async def judges(self, business, url, evidence):
        return self.votes.get(url, [("OpenRouter", "unsure")])


class FakeChecker:
    def __init__(self, pages):
        self.pages = pages

    async def resolves(self, host):
        return host in self.pages

    async def fetch(self, url, country):
        body = self.pages.get(dr.host_of(url))
        if body is None:
            raise OSError("unreachable")
        return wc.extract(url, 200, body, country)


def search(own=None, sources=(), confidence="medium", model="gemini-flash-lite-latest"):
    return {"model": model, "own": own, "possible": [], "sources": list(sources), "evidence": "", "confidence": confidence, "queries": ["q"]}


class ResearchTest(unittest.IsolatedAsyncioTestCase):
    async def test_site_showing_the_phone_and_name_is_confirmed(self):
        pages = {"37hrd.co.uk": "<title>37HRD Photography Cardiff</title><p>Call 029 2000 0000</p>",
                 "matthewsnetmedia.co.uk": "<title>Matthews Net Media - web design</title><p>We build websites</p>"}
        models = FakeModels([search("https://37hrd.co.uk/", ["https://www.facebook.com/37hrd"], "high")])
        outcome = await dr.research(models, FakeChecker(pages), BUSINESS)
        self.assertEqual((outcome["status"], outcome["url"]), ("website", "https://37hrd.co.uk/"))
        self.assertEqual(len(models.calls), 1, "a clear, confirmed first answer needs no second search")

    async def test_web_designer_domain_is_not_the_business_site(self):
        pages = {"matthewsnetmedia.co.uk": "<title>Matthews Net Media - web design</title><p>We build websites in Wales</p>"}
        models = FakeModels([search(), search(model="gemini-2.5-flash")],
                            {"https://matthewsnetmedia.co.uk/": [("Cloudflare x", "not_own"), ("OpenRouter", "not_own")]})
        outcome = await dr.research(models, FakeChecker(pages), BUSINESS)
        self.assertEqual(outcome["status"], "none")
        self.assertEqual(len(models.calls), 2, "a second search from the contact-details angle")
        self.assertIn('"37hrd@matthewsnetmedia.co.uk"', models.calls[1])

    async def test_judges_can_confirm_a_site_named_after_the_business_that_the_page_check_could_not(self):
        pages = {"37hrd.example": "<title>Welcome</title><p>Photography in the valley.</p>"}
        votes = {"https://37hrd.example/": [("Cloudflare x", "own"), ("OpenRouter", "own"), ("Gemini", "own")]}
        outcome = await dr.research(FakeModels([search("https://37hrd.example/"), search()], votes), FakeChecker(pages), BUSINESS)
        self.assertEqual((outcome["status"], outcome["url"]), ("website", "https://37hrd.example/"))

    async def test_without_google_knowledge_and_name_domains_are_checked(self):
        pages = {"37hrd.co.uk": "<title>37HRD Photography Cardiff</title><p>Call 029 2000 0000</p>"}
        outcome = await dr.research(FakeModels([], can_search=False), FakeChecker(pages), BUSINESS)
        self.assertEqual((outcome["status"], outcome["url"]), ("website", "https://37hrd.co.uk/"), "a domain made from the name, confirmed on the page")
        self.assertIn("Google search unavailable", outcome["note"])
        guessed = {"made-up.example": "<title>Something else</title>"}
        wrong = await dr.research(FakeModels([], {"https://made-up.example/": [("OpenRouter", "not_own")]},
                                             suggestions=[("https://made-up.example/", "OpenRouter")], can_search=False), FakeChecker(guessed), BUSINESS)
        self.assertEqual(wrong["status"], "none", "an AI's guess that the page does not support is rejected")

    async def test_domain_for_sale_is_not_a_website(self):
        sale = "https://www.hugedomains.com/domain_profile.cfm?d=aeautorepair.com"
        outcome = await dr.research(FakeModels([], suggestions=[(sale, "Gemini")], can_search=False), FakeChecker({}), BUSINESS)
        self.assertEqual(outcome["status"], "none")
        self.assertTrue(dr.for_sale("https://www.godaddy.com/forsale/aeautorepair.com"))
        self.assertFalse(dr.for_sale("https://www.godaddy.com/"))


class SaveTest(unittest.TestCase):
    def test_saving_marks_catalogue_and_saved_leads(self):
        import psycopg

        url = os.environ["TEST_DATABASE_URL"]
        owner = "bbbb1111-1111-4111-8111-111111111111"
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("delete from public.messages; delete from public.verification_checks; delete from public.businesses")
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            conn.execute("delete from public.profiles where id = %s", (owner,))
            conn.execute("delete from auth.users where id = %s", (owner,))
            conn.execute("insert into auth.users (id) values (%s)", (owner,))
            conn.execute("insert into public.profiles (id) values (%s)", (owner,))
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'gb-wales', 'Wales', 'active', 2, 'ODbL', 'OSM', 'https://download.geofabrik.de/') returning id""").fetchone()[0]
            for name, identity in [("37HRD", "a" * 64), ("Afan Tavern", "b" * 64)]:
                conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name,
                                  address, email, website_status, observed_at, web_status, web_checked_at)
                                values (%s, 'osm_extract', %s, 'https://www.openstreetmap.org/node/1', %s, %s, 'photographer', 'GB', 'Cardiff', '',
                                  'x@example.org', 'unknown', now(), 'no_site_found', now())""", (dataset, identity, identity, name))
            lead = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status, email)
                values (%s, %s, '37HRD', 'GB', 'Wales', 'Cardiff', 'photographer', '', 'unknown', 'x@example.org') returning id""", (owner, "a" * 64)).fetchone()[0]
            conn.execute("update public.businesses set website_verdict = 'no_website_found' where id = %s", (lead,))
            conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by, status)
                            values (%s, %s, 'x@example.org', 'Hi', 'Body text long enough', 'template', 'draft')""", (owner, lead))
            afan = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'Afan Tavern', 'GB', 'Wales', 'Cardiff', 'pub', '', 'unknown') returning id""", (owner, "b" * 64)).fetchone()[0]

            due = dr.due_businesses(conn, 10, False)
            self.assertEqual({row["identity"] for row in due}, {"a" * 64, "b" * 64})
            self.assertEqual(dr.due_businesses(conn, 10, True), [], "nothing was queued")
            conn.execute("update public.places set research_requested_at = now() where name = 'Afan Tavern'")
            self.assertEqual([row["name"] for row in dr.due_businesses(conn, 10, True)], ["Afan Tavern"])

            dr.save(conn, {"identity": "a" * 64}, {"status": "website", "url": "https://37hrd.co.uk/", "note": "Confirmed on the site.",
                                                  "models": ["m"], "queries": ["q"]})
            dr.save(conn, {"identity": "b" * 64}, {"status": "none", "url": None, "note": "No official website found in this search.",
                                                  "models": ["m"], "queries": ["q"]})
            places = dict(conn.execute("select name, prospect_status from public.places").fetchall())
            self.assertEqual(places, {"37HRD": "has_website", "Afan Tavern": "likely_prospect"})
            self.assertIsNone(conn.execute("select 1 from public.businesses where id = %s", (lead,)).fetchone(),
                              "a lead found to have a website is removed automatically (its draft with it)")
            self.assertEqual(conn.execute("select count(*) from public.messages").fetchone()[0], 0)
            self.assertEqual(conn.execute("select review_status, research_at is not null from public.businesses where id = %s", (afan,)).fetchone(),
                             ("qualified", True), "no website found: qualified automatically and marked researched")
            self.assertEqual(conn.execute("select method, verdict from public.verification_checks").fetchone(), ("deep_research", "no_official_found"))
            self.assertEqual(conn.execute("select research_status from public.place_checks where identity = %s", ("a" * 64,)).fetchone()[0], "website")
            emailed = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'Emailed Shop', 'GB', 'Wales', 'Cardiff', 'shop', '', 'unknown') returning id""", (owner, "c" * 64)).fetchone()[0]
            conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by, status)
                            values (%s, %s, 'shop@example.org', 'Hi', 'Body text long enough', 'template', 'draft')""", (owner, emailed))
            conn.execute("select set_config('leadhunter.send', 'on', false)")
            conn.execute("update public.messages set status = 'sent', approved_at = now(), sent_at = now() where business_id = %s", (emailed,))
            conn.execute("select set_config('leadhunter.send', 'off', false)")
            dr.save(conn, {"identity": "c" * 64}, {"status": "website", "url": "https://shop.example/", "note": "x", "models": [], "queries": []})
            self.assertEqual(conn.execute("select website_verdict from public.businesses where id = %s", (emailed,)).fetchone()[0], "owned",
                             "a lead you already emailed is kept as a record")
            self.assertEqual(dr.due_businesses(conn, 10, False), [], "researched businesses are not repeated")



class RepairLeadsTest(unittest.TestCase):
    def test_saved_leads_missing_their_details_are_repaired_once(self):
        import psycopg

        owner = "cccc9999-1111-4111-8111-111111111111"
        with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as conn:
            conn.execute("delete from public.messages")
            conn.execute("delete from public.verification_checks")
            conn.execute("delete from public.businesses")
            conn.execute("delete from public.places where name = 'Repair Cafe'")
            conn.execute("delete from public.datasets where region = 'us-repair'")
            conn.execute("insert into auth.users (id) values (%s) on conflict do nothing", (owner,))
            conn.execute("insert into public.profiles (id) values (%s) on conflict do nothing", (owner,))
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-repair', 'Test', 'active', 1, 'ODbL', 'OSM', 'https://x.example') returning id""").fetchone()[0]
            conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name, address,
                              email, phone, website_status, observed_at, web_status, web_checked_at, overture_emails, overture_phones, overture_socials)
                            values (%s, 'osm_extract', 'r1', 'https://www.openstreetmap.org/node/9', %s, 'Repair Cafe', 'cafe', 'US', 'Dover', '',
                              'Info@Repair.example', '(302) 555-0100', 'unknown', now(), 'no_site_found', now(),
                              array['info@repair.example', 'owner@repair.example'], array['+13025550199'], array['https://facebook.com/repaircafe'])""",
                         (dataset, "e" * 64))
            conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                            values (%s, %s, 'Repair Cafe', 'US', 'Delaware', 'Dover', 'cafe', '', 'unknown')""", (owner, "e" * 64))
            first = conn.execute("select public.repair_lead_evidence()").fetchone()[0]
            self.assertEqual(first["verdicts_set"], 1)
            contacts = set(conn.execute("""select kind, value from public.business_contacts c join public.businesses b on b.id = c.business_id
                                           where b.name = 'Repair Cafe'""").fetchall())
            self.assertEqual(contacts, {("email", "info@repair.example"), ("email", "owner@repair.example"), ("phone", "+13025550100"),
                                        ("phone", "+13025550199"), ("social", "https://facebook.com/repaircafe")})
            self.assertEqual(conn.execute("select website_verdict from public.businesses where name = 'Repair Cafe'").fetchone()[0], "third_party_only")
            self.assertEqual(conn.execute("select public.repair_lead_evidence()").fetchone()[0], {"contacts_added": 0, "verdicts_set": 0},
                             "running it again changes nothing")
            conn.execute("delete from public.businesses where name = 'Repair Cafe'")
            conn.execute("delete from public.places where name = 'Repair Cafe'")
            conn.execute("delete from public.datasets where region = 'us-repair'")


class WebSearchTest(unittest.IsolatedAsyncioTestCase):
    async def test_services_rotate_parse_google_results_and_skip_refused_keys(self):
        import web_search

        os.environ.update({"SERPER_API_KEY": "k1", "SERPAPI_API_KEY": "k2", "TAVILY_API_KEY": "k3"})
        try:
            web = web_search.WebSearch(None, None, log=lambda *_: None)
        finally:
            for key in ("SERPER_API_KEY", "SERPAPI_API_KEY", "TAVILY_API_KEY"):
                os.environ.pop(key)

        async def serper(query, country):
            return {"results": [{"title": "37HRD Photography", "url": "https://37hrd.co.uk/", "snippet": "Cardiff photographer"}],
                    "panel": "https://37hrd.co.uk/"}

        async def serpapi(query, country):
            raise web_search._Refused("the key was refused (HTTP 401)")

        async def tavily(query, country):
            return {"results": [{"title": "Yelp", "url": "https://www.yelp.com/biz/x", "snippet": ""}], "panel": None}

        web._serper, web._serpapi, web._tavily = serper, serpapi, tavily
        first = await web.search("q1")
        self.assertEqual((first["provider"], first["panel"]), ("serper", "https://37hrd.co.uk/"))
        later = [(await web.search(query))["provider"] for query in ("q2", "q3", "q4")]
        self.assertIn("serpapi", web.disabled, "a refused key is skipped for the rest of the run")
        self.assertEqual(set(later), {"serper", "tavily"}, "the working services share the searches")
        self.assertEqual(web.available(), ["serper", "tavily"])

    async def test_google_panel_website_is_checked_and_confirmed(self):
        class FakeWeb:
            def __init__(self):
                self.queries = []

            def available(self):
                return ["serper"]

            async def search(self, query, country="US"):
                self.queries.append(query)
                return {"provider": "serper", "panel": "https://37hrd-photo.example/",
                        "results": [{"title": "37HRD on Facebook", "url": "https://www.facebook.com/37hrd", "snippet": ""}]}

        pages = {"37hrd-photo.example": "<title>37HRD Photography Cardiff</title><p>Call 029 2000 0000</p>"}
        web = FakeWeb()
        outcome = await dr.research(FakeModels([], can_search=False), FakeChecker(pages), BUSINESS, web)
        self.assertEqual((outcome["status"], outcome["url"]), ("website", "https://37hrd-photo.example/"))
        self.assertEqual(len(web.queries), 1, "a business panel website on the first search saves the second search")
        self.assertIn("Google search via Serper", outcome["note"])
        self.assertIn("facebook.com", outcome["note"], "third-party pages found are listed as evidence")


class DirectoryPagesTest(unittest.IsolatedAsyncioTestCase):
    """A listing on a directory (phone, address and name on the page) must never count as the business's own site."""

    class Web:
        def __init__(self, results, panel=None):
            self.results, self.panel = results, panel

        def available(self):
            return ["serper"]

        async def search(self, query, country="US"):
            return {"provider": "serper", "panel": self.panel, "results": self.results}

    class Checker(FakeChecker):
        async def fetch(self, url, country):
            body = self.pages.get(url) or self.pages.get(dr.host_of(url))
            if body is None:
                raise OSError("unreachable")
            return wc.extract(url, 200, body, country)

    async def test_directory_listing_is_not_a_website(self):
        listing = "https://simpletire.com/tire-shops/shop/discount-kar-kare/92305"
        pages = {listing: "<title>Discount Kar Kare - Lewisville</title><p>Call (972) 555-0100, Lewisville TX</p>",
                 "https://simpletire.com/": "<title>SimpleTire: Buy Tires Online</title><p>Shop tires</p>"}
        business = {**BUSINESS, "name": "Discount Kar Kare", "city": "Lewisville", "country": "US", "phone": "+1 972 555 0100", "email": None}
        web = self.Web([{"title": "Discount Kar Kare - SimpleTire", "url": listing, "snippet": "Lewisville"}])
        outcome = await dr.research(FakeModels([], can_search=False), self.Checker(pages), business, web)
        self.assertEqual(outcome["status"], "none")

    async def test_own_site_page_counts_when_the_homepage_is_about_the_business(self):
        clinic = "https://www.adoptpetshelter.org/clinic/"
        pages = {clinic: "<title>A.D.O.P.T. Clinic - Naperville</title><p>Call (630) 555-0100. Naperville</p>",
                 "https://www.adoptpetshelter.org/": "<title>A.D.O.P.T. Pet Shelter and Clinic</title><p>Naperville</p>"}
        business = {**BUSINESS, "name": "A.D.O.P.T. Clinic", "city": "Naperville", "country": "US", "phone": "+1 630 555 0100", "email": None}
        web = self.Web([{"title": "A.D.O.P.T. Clinic", "url": clinic, "snippet": ""}])
        outcome = await dr.research(FakeModels([], can_search=False), self.Checker(pages), business, web)
        self.assertEqual((outcome["status"], outcome["url"]), ("website", clinic))

    def test_web_address_made_from_the_name(self):
        self.assertTrue(dr.address_names_business("Crown Donuts", "https://www.crowndonuts.com/menu"))
        self.assertTrue(dr.address_names_business("Crown Donuts", "https://crown-donuts.wixsite.com/home"))
        self.assertFalse(dr.address_names_business("Crown Donuts", "https://activerain.com/blogsview/2497664/crown-donuts"))
        self.assertFalse(dr.address_names_business("Charlie's Burger and Brews", "https://charlieshamburgers.com/order"))

    async def test_google_panel_pointing_to_a_mall_page_is_not_a_website(self):
        mall = "https://discoverydistrictdallas.com/restaurant/cowboy-chow/"
        pages = {mall: "<title>Cowboy Chow | Discovery District</title><p>Call (214) 555-0100. Dallas</p>",
                 # the mall's homepage lists its restaurants, Cowboy Chow included
                 "https://discoverydistrictdallas.com/": "<title>Discovery District Dallas</title><p>Dining: Cowboy Chow, Taco Joint</p>"}
        business = {**BUSINESS, "name": "Cowboy Chow", "city": "Dallas", "country": "US", "phone": "+1 214 555 0100", "email": None}
        outcome = await dr.research(FakeModels([], can_search=False), self.Checker(pages), business, self.Web([], panel=mall))
        self.assertEqual(outcome["status"], "none")

    def test_named_address_with_an_agreeing_ai_check_is_a_website(self):
        page = {"url": "https://caspiangrillaustin.com/", "verdict": "ambiguous", "reason": "The domain contains the business name.", "named": True}
        votes = {page["url"]: [("Cloudflare x", "own"), ("OpenRouter", "unsure")]}
        self.assertEqual(dr.decide([page], votes)[0], "website")
        self.assertEqual(dr.decide([page], {page["url"]: [("Cloudflare x", "own"), ("Gemini", "not_own")]})[0], "unsure")

    def test_blocked_site_named_after_the_business_and_returned_by_google_is_a_website(self):
        page = {"url": "https://www.coopersbbq.com/", "verdict": "unreachable", "reason": "HTTP 403", "named": True, "from_google": True, "claimed": False}
        self.assertEqual(dr.decide([page], {})[0], "website")
        guessed = {**page, "from_google": False, "claimed": True}
        self.assertEqual(dr.decide([guessed], {})[0], "unsure", "only an AI guessed it: a person checks")

    def test_named_site_with_little_text_counts_when_an_ai_agrees(self):
        page = {"url": "https://www.cuantostacosaustin.com/", "verdict": "unrelated", "reason": "The domain contains the business name.", "named": True}
        self.assertEqual(dr.decide([page], {page["url"]: [("Cloudflare x", "own"), ("OpenRouter", "unsure")]})[0], "website")
        self.assertEqual(dr.decide([page], {page["url"]: [("OpenRouter", "unsure")]})[0], "none")

    async def test_booking_site_with_a_title_full_of_common_words_is_a_listing(self):
        booking = "https://belliata.com/v/dj-nails-salon-seminole-tx-l8362-d128223"
        pages = {booking: "<title>D&J Nails Salon - Seminole TX</title><p>Call (432) 555-0100. Seminole</p>",
                 "https://belliata.com/": "<title>Belliata | Book Nails Salon and Spa Appointments</title><p>Find a salon</p>"}
        business = {**BUSINESS, "name": "D&J Nails Salon", "city": "Seminole", "country": "US", "phone": "+1 432 555 0100", "email": None}
        outcome = await dr.research(FakeModels([], can_search=False), self.Checker(pages), business, self.Web([], panel=booking))
        self.assertEqual(outcome["status"], "none")

    def test_ai_votes_alone_do_not_confirm_a_differently_named_site_that_never_names_the_business(self):
        page = {"url": "https://seriouslyvegan.us/", "verdict": "unrelated", "reason": "No matching name.", "named": False, "claimed": True}
        self.assertNotEqual(dr.decide([page], {page["url"]: [("Cloudflare x", "own"), ("Gemini", "own")]})[0], "website")


class WebsitesNeverReturnTest(unittest.TestCase):
    def test_the_memory_of_a_website_is_kept_for_good(self):
        import psycopg

        with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as conn:
            old, researched, plain = "1" * 63 + "f", "2" * 63 + "f", "3" * 63 + "f"
            conn.execute("delete from public.place_checks where identity in (%s, %s, %s)", (old, researched, plain))
            conn.execute("""insert into public.place_checks (identity, web_status, web_checked_at) values
                            (%s, 'owned', now() - interval '400 days'), (%s, 'no_site_found', now()), (%s, 'no_site_found', now())""",
                         (old, researched, plain))
            conn.execute("update public.place_checks set research_status = 'website', research_at = now() where identity = %s", (researched,))
            conn.execute("select public.prune_place_checks()")
            kept = {row[0] for row in conn.execute("select identity from public.place_checks where identity in (%s, %s, %s)",
                                                    (old, researched, plain)).fetchall()}
            self.assertEqual(kept, {old, researched}, "website findings stay forever; others are cleaned up")
            conn.execute("delete from public.place_checks where identity in (%s, %s)", (old, researched))


if __name__ == "__main__":
    unittest.main(verbosity=2)
