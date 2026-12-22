"""Probe: what Google's business details say about 15 real leads (encrypted output only)."""
import json, os, sys, urllib.request, time
leads = json.load(open(sys.argv[1]))
out = []
for lead in leads:
    q = " ".join(f'"{lead["name"]}" {lead.get("city") or ""} {lead.get("region") or ""}'.split())
    entry = {"lead": lead, "query": q}
    for name, url, key, body in (
        ("serper", "https://google.serper.dev/search", os.environ.get("SERPER_API_KEY", ""), {"q": q, "gl": "us", "num": 10}),
    ):
        if not key:
            entry["error"] = "no key"; continue
        req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"X-API-KEY": key, "Content-Type": "application/json"})
        try:
            data = json.load(urllib.request.urlopen(req, timeout=30))
            entry["knowledgeGraph"] = data.get("knowledgeGraph")
            entry["places"] = data.get("places")
            entry["organic"] = [{k: r.get(k) for k in ("title", "link", "snippet", "rating", "ratingCount")} for r in data.get("organic") or []][:6]
        except Exception as error:
            entry["error"] = str(error)[:200]
    out.append(entry)
    time.sleep(1)
json.dump(out, open(sys.argv[2], "w"))
print("probed", len(out), "with panel", sum(1 for e in out if e.get("knowledgeGraph")), "with places", sum(1 for e in out if e.get("places")))
