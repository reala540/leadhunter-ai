"""End-to-end test of the OSM extract importer on a synthetic extract.

Runs osmium on a small hand-built .osm file. If TEST_DATABASE_URL points at a disposable PostgreSQL
database with the LeadHunter migrations applied, it also loads, re-loads and refuses a truncated load.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import import_osm_extract as importer  # noqa: E402


def square(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


def build_osm(path: Path, include_cafes: bool = True, state_boundary: bool = True) -> None:
    nodes, ways, relations = [], [], []
    next_id = [1000]

    def node(lon, lat, tags=None):
        next_id[0] += 1
        nodes.append((next_id[0], lon, lat, tags or {}))
        return next_id[0]

    def ring(corners, tags=None):
        refs = [node(x, y) for x, y in corners]
        next_id[0] += 1
        ways.append((next_id[0], refs + [refs[0]], tags or {}))
        return next_id[0]

    def boundary(corners, tags):
        way = ring(corners)
        next_id[0] += 1
        relations.append((next_id[0], [way], {"type": "boundary", "boundary": "administrative", **tags}))
        return next_id[0]

    if state_boundary:
        boundary(square(0, 0, 10, 10), {"admin_level": "4", "name": "Texas", "ISO3166-2": "US-TX"})
    else:
        node(9.5, 9.5, {"amenity": "restaurant", "name": "Border Diner", "addr:state": "OK"})
    boundary(square(0, 0, 5, 10), {"admin_level": "6", "name": "Travis County"})
    boundary(square(5, 0, 10, 10), {"admin_level": "6", "name": "Bexar County"})
    boundary(square(1, 1, 3, 3), {"admin_level": "8", "name": "Austin"})
    boundary(square(6, 1, 8, 3), {"admin_level": "8", "name": "Springfield"})
    boundary(square(1, 6, 3, 8), {"admin_level": "8", "name": "Springfield"})
    if include_cafes:
        node(2, 2, {"amenity": "cafe", "name": "Austin Beans", "phone": "+1 512 555 0100", "contact:facebook": "https://facebook.com/beans"})
        node(11, 5, {"amenity": "cafe", "name": "Oklahoma Cafe"})
        node(2.5, 2.5, {"amenity": "cafe"})
        ring(square(2.2, 2.2, 2.3, 2.3), {"amenity": "cafe", "name": "Building Cafe", "addr:housenumber": "12", "addr:street": "Congress Ave"})
    node(2, 7, {"shop": "bakery", "name": "Springfield Bakery"})
    node(7, 2, {"shop": "hairdresser", "name": "Bexar Cuts", "website": "example.com"})
    node(4, 9, {"amenity": "restaurant", "name": "Rural Diner", "addr:city": "Nowhere"})

    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<osm version="0.6" generator="test">']
    tag = lambda tags: "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items())
    for i, lon, lat, tags in nodes:
        lines.append(f'<node id="{i}" version="1" lat="{lat}" lon="{lon}">{tag(tags)}</node>')
    for i, refs, tags in ways:
        lines.append(f'<way id="{i}" version="1">' + "".join(f'<nd ref="{r}"/>' for r in refs) + tag(tags) + "</way>")
    for i, members, tags in relations:
        lines.append(f'<relation id="{i}" version="1">' + "".join(f'<member type="way" ref="{m}" role="outer"/>' for m in members) + tag(tags) + "</relation>")
    lines.append("</osm>")
    xml = path.with_suffix(".osm")
    xml.write_text("\n".join(lines))
    subprocess.run(["osmium", "cat", str(xml), "-o", str(path), "--overwrite"], check=True)


def fake_overture():
    """Overture rows around the fixture: two match OpenStreetMap businesses, the rest exist only in Overture."""
    base = {"socials": [], "phones": [], "emails": [], "websites": [], "operating_status": "open", "sources": ["meta"], "confidence": 0.95,
            "country": "US", "region": "TX", "address": "", "brand": None, "category": "nail_salon"}
    return [
        {**base, "id": "ovt-beans", "name": "Austin Beans", "lat": 2.0, "lon": 2.0, "websites": ["https://austinbeans.example"], "category": "cafe"},
        {**base, "id": "ovt-bakery", "name": "Springfield Bakery", "lat": 7.0, "lon": 2.0, "operating_status": "permanently_closed", "category": "bakery"},
        {**base, "id": "ovt-glow", "name": "Glow Nails", "lat": 1.5, "lon": 1.5, "emails": ["Hi@Glow.example"], "phones": ["+15125550199"],
         "address": "1 Main St, 78701", "socials": ["https://www.facebook.com/glow"]},
        {**base, "id": "ovt-okie", "name": "Okie Nails", "lat": 4.0, "lon": 4.0, "phones": ["+14055550100"], "region": "US-OK"},
        {**base, "id": "ovt-chain", "name": "Chain Nails 12", "lat": 4.5, "lon": 4.5, "phones": ["+15125550111"], "brand": "Chain Nails"},
        {**base, "id": "ovt-dup", "name": "Beans Again", "lat": 3.5, "lon": 3.5, "phones": ["(512) 555-0100"]},
        {**base, "id": "ovt-site", "name": "Has Site Nails", "lat": 3.6, "lon": 3.6, "phones": ["+15125550122"], "websites": ["https://hassite.example"]},
    ]


class ImporterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.pbf = self.dir / "fixture.osm.pbf"
        build_osm(self.pbf)

    def tearDown(self):
        self.tmp.cleanup()

    def process(self, pbf=None, extra=None):
        features = importer.filter_and_export(pbf or self.pbf, self.dir)
        return importer.build_places(features, importer.REGIONS["us-texas"], "2026-11-18T00:00:00Z", extra)

    def test_assigns_locations_and_keeps_same_named_cities_distinct(self):
        places, stats = self.process()
        by_name = {place["name"]: place for place in places}
        self.assertEqual(sorted(by_name), ["Austin Beans", "Bexar Cuts", "Building Cafe", "Rural Diner", "Springfield Bakery"])
        self.assertEqual(stats["outside_region"], 1)
        self.assertEqual(by_name["Austin Beans"]["city_name"], "Austin")
        self.assertEqual(by_name["Austin Beans"]["county_name"], "Travis County")
        self.assertEqual(by_name["Austin Beans"]["website_status"], "third_party_only")
        self.assertEqual(by_name["Bexar Cuts"]["website_status"], "website_candidate")
        self.assertEqual(by_name["Bexar Cuts"]["website"], "https://example.com")
        self.assertEqual(by_name["Building Cafe"]["source_id"].split("/")[0], "way")
        self.assertEqual(by_name["Building Cafe"]["address"], "12 Congress Ave")
        self.assertIsNone(by_name["Rural Diner"]["city_id"])
        self.assertEqual(by_name["Rural Diner"]["address"], "Nowhere")
        springfield_travis = by_name["Springfield Bakery"]
        springfield_bexar = by_name["Bexar Cuts"]
        self.assertEqual(springfield_travis["city_name"], springfield_bexar["city_name"])
        self.assertNotEqual(springfield_travis["city_id"], springfield_bexar["city_id"])
        self.assertEqual(springfield_bexar["county_name"], "Bexar County")
        for place in places:
            self.assertEqual(place["subdivision_code"], "US-TX")
            self.assertRegex(place["identity"], r"^[a-f0-9]{64}$")

    def test_identity_matches_the_app(self):
        url = "https://www.openstreetmap.org/node/123"
        expected = subprocess.run(["node", "-e", f"const c=require('crypto');console.log(c.createHash('sha256').update(JSON.stringify(['osm','{url}'])).digest('hex'))"],
                                  capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(importer.identity_for(url), expected)

    def test_overture_matching_discovery_and_prospect_selection(self):
        rows = fake_overture()
        stats = importer.Counter()
        places, _ = self.process(extra=importer.overture_step(importer.REGIONS["us-texas"], "2026-11-18.0", 100, stats,
                                                              loader=lambda *args: iter(rows)))
        by_name = {p["name"]: p for p in places}
        self.assertEqual(by_name["Austin Beans"]["overture_websites"], ["https://austinbeans.example"])
        self.assertEqual(by_name["Springfield Bakery"]["overture_status"], "permanently_closed")
        added = by_name["Glow Nails"]
        self.assertEqual((added["source"], added["category"], added["city_name"], added["email"]), ("overture", "beauty_salon", "Austin", "hi@glow.example"))
        self.assertEqual(added["identity"], importer.identity_for("ovt-glow", "overture"))
        self.assertTrue(added["source_url"].startswith("https://explore.overturemaps.org/"))
        self.assertNotIn("Okie Nails", by_name, "a business addressed to another state is not added")
        self.assertNotIn("Chain Nails 12", by_name, "branded chains are not added")
        self.assertNotIn("Beans Again", by_name, "a phone already stored is the same business")
        kept = {p["name"] for p in importer.possible_prospects(places, stats)}
        self.assertEqual(kept, {"Building Cafe", "Rural Diner", "Glow Nails"},
                         "own websites (listed in OpenStreetMap or Overture) and closed businesses are dropped")
        self.assertEqual((stats["dropped_has_website"], stats["dropped_closed"]), (2, 1))
        chain = [{"name": f"Quick Lube #{i}", "website_status": "unknown"} for i in range(5)] + [{"name": "Solo Lube", "website_status": "unknown"}]
        self.assertEqual([p["name"] for p in importer.possible_prospects(chain, importer.Counter())], ["Solo Lube"])

    def test_clipping_polygon_fallback(self):
        poly = ["texas", "1", "0 0", "10 0", "10 10", "0 10", "END", "!2", "4 4", "5 4", "5 5", "4 5", "END", "END"]
        shape_ = importer.parse_poly(poly)
        self.assertAlmostEqual(shape_.area, 99.0)
        no_state = self.dir / "nostate.osm.pbf"
        build_osm(no_state, state_boundary=False)
        features = importer.filter_and_export(no_state, self.dir)
        original = importer.clip_polygon
        importer.clip_polygon = lambda region: importer.parse_poly(poly)
        try:
            places, _ = importer.build_places(features, importer.REGIONS["us-texas"], "2026-11-18T00:00:00Z")
        finally:
            importer.clip_polygon = original
        names = {p["name"] for p in places}
        self.assertIn("Austin Beans", names)
        self.assertNotIn("Oklahoma Cafe", names, "outside the polygon")
        self.assertNotIn("Border Diner", names, "tagged with another state")

    def test_fit_budget_drops_overture_only_businesses_first(self):
        places = [{"name": "osm", "source": "osm"}, {"name": "phone", "source": "overture"}, {"name": "mail", "source": "overture", "email": "a@b.co"}]
        self.assertEqual([p["name"] for p in importer.fit_budget(places, 3)], ["osm", "phone", "mail"])
        self.assertEqual([p["name"] for p in importer.fit_budget(places, 2)], ["osm", "mail"])
        with self.assertRaises(RuntimeError):
            importer.fit_budget(places, 0)

    def test_overture_only_backup_uses_overture_boundaries(self):
        from shapely.geometry import box
        areas = [("region", "r1", "Texas", box(0, 0, 10, 10)), ("county", "c1", "Travis County", box(0, 0, 5, 10)),
                 ("county", "c2", "Denverish", box(5, 0, 10, 10)), ("locality", "l1", "Austin", box(1, 1, 3, 3))]
        stats = importer.Counter()
        places = importer.overture_only_places(importer.REGIONS["us-texas"], "2026-11-18.0", 100, stats,
                                               loader=lambda *args: iter(fake_overture()), areas_loader=lambda *args: areas)
        by_name = {p["name"]: p for p in places}
        self.assertEqual((by_name["Glow Nails"]["city_name"], by_name["Glow Nails"]["county_name"]), ("Austin", "Travis County"))
        self.assertEqual(by_name["Glow Nails"]["city_id"], "ovt:l1")
        self.assertNotIn("Has Site Nails", by_name, "a business with its own website is not added")
        self.assertNotIn("Okie Nails", by_name)
        self.assertEqual(stats["overture_only"], 1)
        other = [dict(row, id="ovt-city", name="City County Cuts", lat=7.0, lon=7.0, phones=["+15125550177"]) for row in fake_overture()[:1]]
        other[0]["websites"] = ["https://citycuts.square.site/"]
        other[0]["category"] = "barber"
        kept = importer.overture_only_places(importer.REGIONS["us-texas"], "2026-11-18.0", 100, importer.Counter(),
                                             loader=lambda *args: iter(other), areas_loader=lambda *args: areas)
        self.assertEqual(kept[0]["city_name"], "Denverish", "a consolidated city-county is used as the city")
        self.assertEqual(kept[0]["overture_websites"], ["https://citycuts.square.site/"], "free-builder sites are kept for the upgrade check")

    def test_overture_identity_matches_the_app(self):
        expected = subprocess.run(["node", "-e", "const c=require('crypto');console.log(c.createHash('sha256').update(JSON.stringify(['overture','ovt-1'])).digest('hex'))"],
                                  capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(importer.identity_for("ovt-1", "overture"), expected)

    @unittest.skipUnless(os.environ.get("TEST_DATABASE_URL"), "TEST_DATABASE_URL not set")
    def test_load_reload_and_refuse_truncated_refresh(self):
        import psycopg
        url = os.environ["TEST_DATABASE_URL"]
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute("delete from public.datasets; delete from public.place_checks")
        region = importer.REGIONS["us-texas"]
        places, _ = self.process()
        self.assertEqual(importer.load(url, "us-texas", region, places, None, 0.5), 5)
        self.assertEqual(importer.load(url, "us-texas", region, places, None, 0.5), 5)
        small = self.dir / "small.osm.pbf"
        build_osm(small, include_cafes=False)
        truncated, _ = self.process(small)
        self.assertEqual(len(truncated), 3)
        with self.assertRaises(Exception):
            importer.load(url, "us-texas", region, truncated[:2], None, 0.5)
        with psycopg.connect(url) as conn:
            statuses = dict(conn.execute("select status, count(*) from public.datasets group by status").fetchall())
            active = conn.execute("select count(*) from public.place_search").fetchone()[0]
            failed_rows = conn.execute("select count(*) from public.places p join public.datasets d on d.id = p.dataset_id where d.status = 'failed'").fetchone()[0]
        self.assertEqual(statuses, {"active": 1, "superseded": 1, "failed": 1})
        self.assertEqual(active, 5)
        self.assertEqual(failed_rows, 0)


class DetailsTest(unittest.TestCase):
    def test_map_details_are_kept_without_guessing(self):
        details = importer.osm_details({"cuisine": "mexican; tacos", "takeaway": "yes", "delivery": "no", "outdoor_seating": "yes",
                                        "opening_hours": "Mo-Sa 11:00-21:00", "shop": "yes", "name": "Taco More"})
        self.assertEqual(details, {"cuisine": ["mexican", "tacos"], "takeaway": True, "outdoor_seating": True, "hours": True})
        self.assertIsNone(importer.osm_details({"name": "Plain", "amenity": "restaurant"}))
        self.assertEqual(importer.osm_details({"shop": "tyres"}), {"shop": "tyres"})
        merged = json.loads(importer.with_details(json.dumps({"cuisine": ["thai"]}), {"overture_category": "thai_restaurant", "x": None}))
        self.assertEqual(merged, {"cuisine": ["thai"], "overture_category": "thai_restaurant"})
        self.assertIsNone(importer.with_details(None, {"overture_category": None}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
