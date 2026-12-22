"""How often OpenStreetMap records details beyond name and contacts for businesses without a website (counts only)."""
import collections, json, sys
from pathlib import Path
sys.path.insert(0, "scripts")
import import_osm_extract as imp
work = Path(sys.argv[1])
features = imp.filter_and_export(work / "extract.osm.pbf", work)
pois = []
for line in open(features):
    line = line.strip().lstrip("\x1e")
    if not line:
        continue
    p = json.loads(line).get("properties") or {}
    if p.get("boundary") == "administrative":
        continue
    cat = imp.category_for(p)
    if cat and p.get("name"):
        pois.append((cat, p))
web = lambda p: p.get("website") or p.get("contact:website") or p.get("url")
prospects = [(c, p) for c, p in pois if not web(p)]
email = [(c, p) for c, p in prospects if p.get("email") or p.get("contact:email")]
print(sys.argv[2], "businesses", len(pois), "no website", len(prospects), "with email", len(email))
keys = ["cuisine", "opening_hours", "takeaway", "delivery", "outdoor_seating", "drive_through", "diet:vegan", "description", "craft", "shop",
        "service:vehicle:tyres", "beauty", "healthcare:speciality", "sport", "wheelchair", "check_date", "start_date"]
for label, group in (("no-website", prospects), ("with email", email)):
    if not group:
        continue
    print(f"  {label}: {len(group)}")
    for k in keys:
        n = sum(1 for _, p in group if p.get(k))
        if n:
            print(f"    {k:22} {n:5} ({100*n/len(group):.0f}%)")
print("  cuisine:", collections.Counter(p["cuisine"] for _, p in prospects if p.get("cuisine")).most_common(8))
print("  by category (no website): share with cuisine or hours")
for cat, n in collections.Counter(c for c, _ in prospects).most_common(10):
    rows = [p for c, p in prospects if c == cat]
    print(f"    {cat:15} {n:5}  cuisine {sum(1 for p in rows if p.get('cuisine')):4}  hours {sum(1 for p in rows if p.get('opening_hours')):4}")
