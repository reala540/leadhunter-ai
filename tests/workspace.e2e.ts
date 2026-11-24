import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("the built app protects private routes and signs in the configured administrator and submits CSV evidence", { timeout: 25000 }, async () => {
  const admin = { id: "aaaa1111-1111-4111-8111-111111111111", email: "fixture@example.org", app_metadata: {}, user_metadata: {} };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const accessToken = encode({ alg: "HS256", typ: "JWT" }) + "." +
    encode({ sub: admin.id, exp: Math.floor(Date.now() / 1000) + 3600 }) + ".Zml4dHVyZQ";
  const jobId = "cccc1111-1111-4111-8111-111111111111";
  let imported: { records?: { source_url: string }[] } | undefined;
  const fixture = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/auth/v1/token?grant_type=password") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const posted = JSON.parse(Buffer.concat(chunks).toString());
      if (posted.email === admin.email && posted.password === "fixture-password") {
        response.end(JSON.stringify({ access_token: accessToken, token_type: "bearer", expires_in: 3600, refresh_token: "fixture-refresh", user: admin }));
        return;
      }
      response.writeHead(400).end(JSON.stringify({ message: "Invalid credentials", code: "invalid_credentials" }));
      return;
    }
    if (request.headers.authorization !== "Bearer " + accessToken) {
      response.writeHead(401).end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    if (request.url === "/auth/v1/user") {
      response.end(JSON.stringify(admin));
      return;
    }
    if (request.url === "/rest/v1/rpc/import_businesses") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      imported = JSON.parse(Buffer.concat(chunks).toString());
      response.end(JSON.stringify(jobId));
      return;
    }
    if (request.url?.startsWith("/rest/v1/discovery_jobs?") && request.method === "GET") {
      response.end(JSON.stringify([{ scanned: 1, imported: 1, rejected: 0, excluded: 0, deduplicated: 0 }]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/lead_list?") && request.url.includes("has_email")) {
      response.end(JSON.stringify([{ id: "dddd1111-1111-4111-8111-111111111111", name: "=Fixture", has_email: false }]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/business_sources?")) {
      response.end(JSON.stringify([{ business_id: "dddd1111-1111-4111-8111-111111111111", source_url: "https://www.openstreetmap.org/node/2",
        collected_at: "2026-11-18T00:00:00Z", discovery_jobs: { source_license: "OpenStreetMap contributors — Open Database License (ODbL)" } }]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/businesses?") && request.url.includes("business_sources")) {
      response.end(JSON.stringify([{ name: "=Fixture", business_sources: [{
        source_url: "https://www.openstreetmap.org/node/2",
        discovery_jobs: { source_license: "OpenStreetMap contributors — Open Database License (ODbL)" },
      }] }]));
      return;
    }
    // My leads, Done view: one lead already emailed.
    if (request.url?.startsWith("/rest/v1/lead_list?") && request.method === "GET" && request.url.includes("stage.neq.prospect")) {
      response.setHeader("Content-Range", "0-0/1");
      response.end(JSON.stringify([{ id: "ffff1111-1111-4111-8111-111111111111", name: "Emailed Barber", city: "Dover", region: "Delaware", country: "US",
        category: "barber", website_status: "unknown", website_verdict: "third_party_only", review_status: "qualified", stage: "contacted",
        email: "a@example.org", phone: null, discovered_at: "2026-11-20T00:00:00Z" }]));
      return;
    }
    // Deep research page: three finished results and one still running (only for the fixture's own time window).
    if (request.url?.startsWith("/rest/v1/active_places?") && request.url.includes("2020-01-01T")) {
      const base = { identity: "", city_name: "Cardiff", subdivision_name: "Wales", research_url: null, research_note: "",
        research_requested_at: "2026-11-21T10:05:00Z" };
      response.end(JSON.stringify([
        { ...base, id: "eeee1111-1111-4111-8111-111111111111", identity: "1".repeat(64), name: "No Site Cafe", research_status: "none", research_at: "2026-11-21T10:09:00Z" },
        { ...base, id: "eeee2222-2222-4222-8222-222222222222", identity: "2".repeat(64), name: "Has Site Salon", research_status: "website",
          research_url: "https://hassite.example/", research_at: "2026-11-21T10:09:00Z" },
        { ...base, id: "eeee3333-3333-4333-8333-333333333333", identity: "3".repeat(64), name: "Maybe Bakery", research_status: "unsure",
          research_url: "https://maybe.example/", research_at: "2026-11-21T10:09:00Z" },
        { ...base, id: "eeee4444-4444-4444-8444-444444444444", identity: "4".repeat(64), name: "Pending Pub", research_status: null, research_at: null },
      ]));
      return;
    }
    // Deep research page: two saved leads researched from My leads.
    if (request.url?.startsWith("/rest/v1/businesses?") && request.url.includes("research_requested_at") && request.url.includes("2020-01-01T")) {
      const lead = { city: "Dover", region: "Delaware", research_requested_at: "2026-11-21T10:05:00Z", research_at: "2026-11-21T10:09:00Z" };
      response.end(JSON.stringify([
        { ...lead, id: "abcd1111-1111-4111-8111-111111111111", identity: "a".repeat(64), name: "Lead Without Site" },
        { ...lead, id: "abcd2222-2222-4222-8222-222222222222", identity: "b".repeat(64), name: "Lead With Site" },
      ]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/verification_checks?") && request.url.includes("deep_research")) {
      response.end(JSON.stringify([
        { business_id: "abcd1111-1111-4111-8111-111111111111", verdict: "no_official_found", url: null, reasoning: "Deep research: none", checked_at: "2026-11-21T10:09:00Z" },
        { business_id: "abcd2222-2222-4222-8222-222222222222", verdict: "official_website", url: "https://leadsite.example/", reasoning: "Deep research: site", checked_at: "2026-11-21T10:09:00Z" },
      ]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/enrichment_runs?") && request.url.includes("2020-01-01T")) {
      response.end(JSON.stringify([{ status: "running", processed: 3, summary: {}, started_at: "2026-11-21T10:06:00Z", finished_at: null, error: null }]));
      return;
    }
    if (request.url?.startsWith("/rest/v1/")) {
      response.setHeader("Content-Range", "*/0");
      response.end("[]");
      return;
    }
    response.writeHead(404).end("{}");
  }).listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const upstream = fixture.address();
  assert.ok(upstream && typeof upstream === "object");
  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "0"], {
    env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:" + upstream.port,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture", LEADHUNTER_ADMIN_ID: admin.id },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  next.stdout.on("data", (chunk) => { logs += chunk; });
  next.stderr.on("data", (chunk) => { logs += chunk; });
  try {
    let base: string | undefined;
    for (let count = 0; count < 100; count++) {
      base = /http:\/\/127\.0\.0\.1:\d+/.exec(logs)?.[0];
      if (base && logs.includes("Ready")) break;
      if (next.exitCode !== null) break;
      await delay(100);
    }
    assert.ok(base, logs);
    const unsubscribe = await fetch(base + "/unsubscribe?token=x", { redirect: "manual" });
    assert.equal(unsubscribe.status, 200);
    assert.match(await unsubscribe.text(), /Confirm that you no longer want/);
    const badToken = await fetch(base + "/api/unsubscribe", { method: "POST", body: new URLSearchParams({ token: "not-a-token" }), redirect: "manual" });
    assert.equal(badToken.headers.get("location") && new URL(badToken.headers.get("location")!, base).search, "?status=invalid");
    for (const route of ["/", "/dashboard", "/discover", "/discover/accuracy", "/discover/export", "/leads", "/leads/export", "/jobs", "/outreach", "/pipeline",
      "/research", "/settings", "/api/gmail/connect", "/api/gmail/callback"]) {
      const result: Response = await fetch(base + route, { redirect: "manual" });
      assert.ok([303, 307].includes(result.status), route + " returned " + result.status);
      assert.equal(new URL(result.headers.get("location") ?? "", base).pathname, "/login");
    }
    const login = await fetch(base + "/login");
    const action = /name="(\$ACTION_ID_[a-z\d]+)"/i.exec(await login.text())?.[1];
    assert.ok(action, "Sign-in form action is present");
    const submit = (password: string) => {
      const form = new FormData();
      form.set(action, "");
      form.set("email", admin.email);
      form.set("password", password);
      return fetch(base + "/login", { method: "POST", body: form, redirect: "manual", headers: { Origin: base } });
    };
    assert.equal((await submit("wrong")).headers.get("location"), "/login?error=1");
    const signedIn = await submit("fixture-password");
    assert.equal(signedIn.headers.get("location"), "/dashboard");
    const cookie = signedIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    assert.match(cookie, /auth-token/);
    const dashboard = await fetch(base + "/dashboard", { headers: { Cookie: cookie }, redirect: "manual" });
    assert.equal(dashboard.status, 200, logs);
    const html = await dashboard.text();
    assert.match(html, /Discovered businesses/);
    assert.match(html, /How it works/);
    assert.match(html, /aria-current="page" href="\/dashboard"/);
    assert.match(html, />0<\/dd>/);
    const leads = await fetch(base + "/leads", { headers: { Cookie: cookie } });
    const leadsHtml = (await leads.text()).replaceAll("<!-- -->", "");
    assert.match(leadsHtml, /No leads match this view/);
    assert.match(leadsHtml, /What&#x27;s left|What's left/, "the What's left box is shown");
    assert.match(leadsHtml, /1\. Need deep research/);
    assert.match(leadsHtml, />To do</);
    assert.doesNotMatch(leadsHtml, />Saved today</, "Saved today moved into Search and filters");
    const exportResponse = await fetch(base + "/leads/export", { headers: { Cookie: cookie } });
    assert.equal(exportResponse.status, 200);
    const csv = await exportResponse.text();
    assert.match(csv, /"'=Fixture"/);
    assert.match(csv, /https:\/\/www.openstreetmap.org\/node\/2,OpenStreetMap contributors/);
    const discover = await fetch(base + "/discover", { headers: { Cookie: cookie } });
    const discoverHtml = await discover.text();
    assert.match(discoverHtml, /Indexed business data is not loaded yet/);
    assert.match(discoverHtml, /US time \(New York\)/, "the US and Kenya clocks are on every page");
    assert.match(discoverHtml, /Kenya time/);
    assert.doesNotMatch(discoverHtml, /Search indexed businesses/, "the empty stored search is hidden until data exists");
    assert.doesNotMatch(discoverHtml, /live-search/);
    assert.match(discoverHtml, /<details class="panel" id="csv-import" open="">/);
    const csvTab = await fetch(base + "/discover?method=csv", { headers: { Cookie: cookie } });
    assert.match(await csvTab.text(), /<details class="panel" id="csv-import" open="">/);
    for (const [path, heading] of [["/jobs", "Verification jobs"], ["/outreach", "Ready to send"], ["/pipeline", "<h1>Deals</h1>"], ["/settings", "Sender identity"], ["/research", "Nothing is being researched"]]) {
      const response: Response = await fetch(base + path, { headers: { Cookie: cookie }, redirect: "manual" });
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), new RegExp(heading));
    }
    const done = await (await fetch(base + "/leads?done=1", { headers: { Cookie: cookie } })).text();
    assert.match(done, /Emailed Barber/);
    assert.match(done, /✉ Done/);
    assert.doesNotMatch(done, /value="ffff1111-1111-4111-8111-111111111111"/, "an emailed lead has no tick box");
    assert.doesNotMatch(done, /Draft emails for selected/, "no bulk actions in the Done view");
    const research = await (await fetch(base + "/research?since=2020-01-01T00:00:00.000Z&back=%2Fdiscover", { headers: { Cookie: cookie } })).text();
    const box = (id: string) => new RegExp(`<input[^>]*value="${id}"[^>]*>`).exec(research)?.[0] ?? "";
    assert.match(box("eeee1111-1111-4111-8111-111111111111"), /checked/, "no website found: ticked for you");
    assert.doesNotMatch(box("eeee3333-3333-4333-8333-333333333333"), /checked/, "possible website: left for you to decide");
    assert.doesNotMatch(research, /value="eeee2222-2222-4222-8222-222222222222"/, "has a website: cannot be selected");
    assert.doesNotMatch(research, /value="eeee4444-4444-4444-8444-444444444444"/, "still being researched: not selectable yet");
    assert.match(research, /Continue with ticked in My leads/);
    assert.match(box("lead:abcd1111-1111-4111-8111-111111111111"), /checked/, "a saved lead with no website found is ticked");
    assert.doesNotMatch(research, /value="lead:abcd2222-2222-4222-8222-222222222222"/, "a saved lead with a website cannot be ticked");
    assert.match(research.replaceAll("<!-- -->", ""), /5 done, 1 to go/);
    const storedExport = await fetch(base + "/discover/export?country=US", { headers: { Cookie: cookie } });
    assert.equal(storedExport.status, 404);
    const importAction = [...discoverHtml.matchAll(/name="(\$ACTION_ID_[a-z\d]+)"/gi)].at(-1)?.[1];
    assert.ok(importAction);
    const importForm = (csv: string) => {
      const form = new FormData();
      form.set(importAction, "");
      form.set("csv", new File([csv], "fixture.csv", { type: "text/csv" }));
      form.set("license", "Fixture license");
      form.set("limit", "100");
      return fetch(base + "/discover", { method: "POST", body: form, redirect: "manual", headers: { Cookie: cookie, Origin: base } });
    };
    assert.match((await importForm("wrong,header")).headers.get("location") ?? "", /^\/discover\?error=/);
    assert.equal(imported, undefined);
    const importedResponse = await importForm("name,country,city,category,source_url\nFixture,US,Albany,Books,https://example.org/source");
    assert.equal(importedResponse.headers.get("location"), "/discover?job=" + jobId, logs);
    assert.equal((imported as { records?: { source_url: string }[] } | undefined)?.records?.[0]?.source_url, "https://example.org/source");
    const receipt = await fetch(base + "/discover?job=" + jobId, { headers: { Cookie: cookie } });
    assert.match(await receipt.text(), /Import complete/);
  } finally {
    if (next.exitCode === null) {
      const exited = once(next, "exit");
      next.kill();
      await exited;
    }
    fixture.closeAllConnections();
    await new Promise<void>((resolve, reject) => fixture.close((error) => error ? reject(error) : resolve()));
  }
});
