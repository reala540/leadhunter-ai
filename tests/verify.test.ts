import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicAddress, robotsAllows, safeUrl } from "../lib/net";
import { assessOwnership, domainCandidates, extractPage, verifyBusiness, type LeadFacts } from "../lib/verify";

const lead: LeadFacts = { name: "Rosie's Bakery Ltd", country: "GB", city: "Bristol", address: "12 Park Street",
  website: null, website_status: "unknown", email: null, phone: "+441179000000" };
const page = (body: string, finalUrl = "https://rosiesbakery.co.uk/") => ({ url: finalUrl, finalUrl, status: 200, contentType: "text/html", body });
const ownedHtml = `<html><head><title>Rosie&#39;s Bakery | Fresh bread in Bristol</title></head><body>
  <p>Visit us at 12 Park Street, Bristol.</p><a href="tel:+44 117 900 0000">Call</a>
  <a href="mailto:hello@rosiesbakery.co.uk">Email</a><a href="/contact">Contact us</a><script>var x="spam@evil.com"</script></body></html>`;

test("rejects private, reserved and mapped addresses and unsafe URLs", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2001:db8::1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const url of ["ftp://example.com", "http://127.0.0.1/", "http://[::1]/", "https://user:pw@example.com", "https://example.com:8080/", "http://router.local/", "http://intranet/"]) {
    assert.equal(safeUrl(url), null, url);
  }
  assert.equal(safeUrl("https://Example.com/a#b")?.href, "https://example.com/a");
});

test("honours robots.txt rules for our agent and wildcards", () => {
  const robots = "User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: OtherBot\nDisallow: /";
  assert.equal(robotsAllows(robots, "/"), true);
  assert.equal(robotsAllows(robots, "/private/x"), false);
  assert.equal(robotsAllows(robots, "/private/ok/page"), true);
  assert.equal(robotsAllows("User-agent: LeadHunterBot\nDisallow: /", "/anything"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /*.pdf$", "/menu.pdf"), false);
});

test("extracts contacts and confirms ownership from matching phone and address", () => {
  const evidence = extractPage(page(ownedHtml), "GB");
  assert.equal(evidence.title, "Rosie's Bakery | Fresh bread in Bristol");
  assert.deepEqual(evidence.emails, ["hello@rosiesbakery.co.uk"]);
  assert.ok(evidence.phones.includes("+441179000000"));
  assert.deepEqual(evidence.contactLinks, ["https://rosiesbakery.co.uk/contact"]);
  const assessment = assessOwnership(lead, evidence);
  assert.equal(assessment.verdict, "owned");
  assert.ok(assessment.signals.phone && assessment.signals.address && assessment.signals.nameInTitle);
});

test("distinguishes parked, unrelated and ambiguous pages", () => {
  assert.equal(assessOwnership(lead, extractPage(page("<title>rosiesbakery.co.uk is for sale</title><p>This domain may be for sale. Buy this domain.</p>"), "GB")).verdict, "parked");
  assert.equal(assessOwnership(lead, extractPage(page("<title>Acme Plumbing</title><p>Plumbers in Leeds</p>", "https://acme.example/"), "GB")).verdict, "unrelated");
  assert.equal(assessOwnership(lead, extractPage(page("<title>Rosie's Bakery</title><p>Cakes in Manchester</p>", "https://cakes.example/"), "GB")).verdict, "ambiguous");
  assert.equal(extractPage(page("<p>We do not accept unsolicited marketing emails.</p>"), "GB").noMarketing, true);
  const neighbour = extractPage(page("<title>Avery Ranch Wine</title><p>Tenants: 0117 900 0000, 12 Park Street, Bristol</p>", "https://wine.example/"), "GB");
  assert.notEqual(assessOwnership(lead, neighbour).verdict, "owned", "a matching phone and address without the business name is not ownership");
});

test("suggests country-specific domains from the business name", () => {
  const domains = domainCandidates(lead.name, "GB");
  assert.ok(domains.includes("rosiesbakery.co.uk"));
  assert.ok(domains.every((domain) => !domain.includes("ltd")));
  assert.ok(domainCandidates("Joe's Pizza", "AU").includes("joespizza.com.au"));
  assert.ok(domainCandidates("Big C Vanity", "US").includes("bigcvanity.com"), "single letters are kept in domains");
});

test("verification finds an owned site by domain guess and corroborates contacts", async () => {
  const fetched: string[] = [];
  const result = await verifyBusiness({ ...lead, email: "hello@rosiesbakery.co.uk" }, {
    resolves: async (host) => host === "rosiesbakery.co.uk",
    fetchPage: async (url) => {
      fetched.push(url);
      return url.endsWith("/contact") ? page("<p>Call 0117 900 0000 or bookings@rosiesbakery.co.uk</p>", url) : page(ownedHtml, url);
    },
  });
  assert.equal(result.verdict, "owned");
  assert.equal(result.website, "https://rosiesbakery.co.uk/");
  assert.deepEqual(fetched, ["https://rosiesbakery.co.uk/", "https://rosiesbakery.co.uk/contact"]);
  const email = result.contacts.find((contact) => contact.value === "hello@rosiesbakery.co.uk");
  assert.equal(email?.status, "corroborated");
  assert.ok(result.contacts.some((contact) => contact.value === "bookings@rosiesbakery.co.uk" && contact.source === "website"));
  assert.ok(result.checks.every((check) => check.reasoning.length > 0));
});

test("verification reports prospects: no website, social-only, unreachable", async () => {
  const none = await verifyBusiness(lead, { resolves: async () => false, fetchPage: async () => { throw new Error("unexpected"); } });
  assert.equal(none.verdict, "no_website_found");
  assert.equal(none.contacts.find((contact) => contact.kind === "phone")?.status, "source_listed");

  const social = await verifyBusiness({ ...lead, website: "https://www.facebook.com/rosies" }, {
    resolves: async () => false, fetchPage: async () => { throw new Error("must not fetch social sites"); } });
  assert.equal(social.verdict, "third_party_only");

  const down = await verifyBusiness({ ...lead, website: "https://rosies-old.example/" }, {
    resolves: async () => false, fetchPage: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(down.verdict, "unreachable");

  const searched = await verifyBusiness(lead, {
    resolves: async () => false,
    search: async () => ({ urls: ["https://www.yelp.co.uk/biz/rosies", "https://rosies-bristol.example/"], claimed: null, summary: "", provider: "test" }),
    fetchPage: async (url) => page(ownedHtml, url),
  });
  assert.equal(searched.verdict, "owned");
  assert.equal(searched.checks.find((check) => check.verdict === "owned")?.method, "web_search");
});

test("a Google search claim is confirmed on the page, or held for review with OpenRouter's second opinion", async () => {
  const claim = (claimed: string | null, urls = claimed ? [claimed] : []) => async () => ({ urls, claimed, summary: "Found on Google", provider: "Google (via Gemini)" });
  const blocked = async () => { throw new Error("HTTP 403"); };

  const confirmed = await verifyBusiness(lead, { resolves: async () => false, search: claim("https://rosies-bristol.example/"), fetchPage: async (url) => page(ownedHtml, url) });
  assert.equal(confirmed.verdict, "owned", "the claimed site passes the ownership test");

  const held = await verifyBusiness(lead, { resolves: async () => false, search: claim("https://rosies-bristol.example/"), fetchPage: blocked,
    secondOpinion: async () => "own" });
  assert.equal(held.verdict, "ambiguous", "a site Google found but the page check could not confirm is not a prospect");
  assert.equal(held.website, "https://rosies-bristol.example/");
  assert.match(held.checks.find((check) => check.verdict === "search_claims_site")?.reasoning ?? "", /second opinion: own/);

  const unsure = await verifyBusiness(lead, { resolves: async () => false, search: claim("https://rosies-bristol.example/"), fetchPage: blocked });
  assert.equal(unsure.verdict, "ambiguous", "without a second opinion the claim is still held for review");

  const rejected = await verifyBusiness(lead, { resolves: async () => false, search: claim("https://rosies-bristol.example/"), fetchPage: blocked,
    secondOpinion: async () => "not_own" });
  assert.equal(rejected.verdict, "no_website_found");
  assert.ok(rejected.checks.some((check) => check.verdict === "search_claim_rejected"));

  const nothing = await verifyBusiness(lead, { resolves: async () => false, search: claim(null, ["https://www.facebook.com/rosies"]), fetchPage: blocked });
  assert.equal(nothing.verdict, "no_website_found");
  assert.match(nothing.checks.find((check) => check.verdict === "no_result")?.reasoning ?? "", /Google \(via Gemini\) found no website/);
});

test("Google search through Gemini rotates models, skips ones that cannot search, and reads the result", async () => {
  const { googleSearch, cleanUrl } = await import("../lib/search");
  process.env.GEMINI_API_KEY = "test-key";
  const calls: string[] = [];
  const grounded = { candidates: [{ content: { parts: [{ text: '```json\n{"own_website": "rosiesbakery.co.uk", "reason": "Official site in results"}\n```' }] },
    groundingMetadata: { webSearchQueries: ["Rosie's Bakery Bristol"], groundingChunks: [{ web: { uri: "https://vertexaisearch.cloud.google.com/x", title: "yelp.co.uk" } },
      { web: { title: "rosiesbakery.co.uk" } }] } }] };
  const fake = (async (url: string, init?: RequestInit) => {
    if (url.includes("/models?")) return new Response(JSON.stringify({ models: [
      { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] }] }));
    const model = /models\/([^:]+):/.exec(url)![1];
    calls.push(model);
    assert.deepEqual(JSON.parse(String(init?.body)).tools, [{ google_search: {} }]);
    if (model === "gemini-2.5-flash-lite") return new Response("{}", { status: 429 });
    return new Response(JSON.stringify(grounded));
  }) as typeof fetch;
  const first = await googleSearch(lead, fake);
  assert.deepEqual(calls, ["gemini-2.5-flash-lite", "gemini-2.5-flash"], "a model out of free allowance passes to the next one");
  assert.equal(first.claimed, "https://rosiesbakery.co.uk/");
  assert.deepEqual(first.urls, ["https://rosiesbakery.co.uk/", "https://yelp.co.uk/"]);
  assert.match(first.provider, /gemini-2.5-flash\)/);
  calls.length = 0;
  await googleSearch(lead, fake);
  assert.equal(calls[0], "gemini-2.5-flash", "the next search starts with the next model");
  await assert.rejects(googleSearch(lead, (async (url: string) => url.includes("/models?") ? fake(url) : new Response("{}", { status: 429 })) as typeof fetch),
    /No Gemini model could search Google right now .*free limit reached/);
  delete process.env.GEMINI_API_KEY;
  assert.equal(cleanUrl("null"), null);
  assert.equal(cleanUrl("javascript:alert(1)"), null);
});

test("finds a Square-hosted business site using its public page content", async () => {
  const url = "https://20kcutz.square.site/";
  const fixture = { ...lead, name: "20K Cutz", country: "US", city: "Phoenix", address: "4405 E Ray Rd",
    email: null, phone: "+17158216133", website: null };
  const html = '<meta name="generator" content="Square Online"><script>' +
    '{"subdomain":"20kcutz.square.site","ops":[{"insert":"Phoenix, AZ 85044\\n(715)-821-6133"}]}</script>';
  const check = (body: string) => verifyBusiness(fixture, {
    resolves: async (host) => host === "20kcutz.square.site",
    fetchPage: async () => page(body, url),
  });
  assert.equal((await check(html)).verdict, "owned");
  assert.notEqual((await check(html.replace("821-6133", "555-0100"))).verdict, "owned");
});

test("rechecks a website found in the catalogue even when its URL does not match the lead name", async () => {
  const wix = "https://bakeshop.wixsite.com/bristol/visit";
  const result = await verifyBusiness({ ...lead, website: "https://booksy.com/rosies", websiteCandidates: [wix] }, {
    resolves: async () => false,
    fetchPage: async (url) => page(ownedHtml, url),
  });
  assert.equal(result.verdict, "owned");
  assert.equal(result.website, wix);
});

test("a confirmed free-builder site with specific gaps becomes a website-upgrade lead", async () => {
  const { siteFeatures, siteImprovements } = await import("../lib/verify");
  const filler = "<p>" + "Fresh fades and classic cuts in Bristol. ".repeat(80) + "</p>";
  assert.deepEqual(siteImprovements(siteFeatures("<html>" + filler + "</html>"), "barber").length, 5);
  assert.deepEqual(siteImprovements(siteFeatures("<html><body>tiny</body></html>"), "barber"), [], "never pitch on a page too thin to judge");
  const html = `<html><head><title>Rosie's Bakery</title><meta name="viewport" content="width=device-width"></head><body>${filler}
    <p>12 Park Street, Bristol</p><a href="tel:+441179000000">Call</a><p>Menu and prices</p></body></html>`;
  const result = await verifyBusiness({ ...lead, category: "bakery" }, {
    resolves: async () => false,
    search: async () => ({ urls: ["https://rosies.square.site/"], claimed: null, summary: "", provider: "test" }),
    fetchPage: async (url) => page(html, url),
  });
  assert.equal(result.verdict, "upgrade");
  assert.deepEqual(result.checks.find((check) => check.verdict === "upgrade")?.signals.improvements, ["Opening hours aren't shown."]);
  const ownSite = await verifyBusiness(lead, { resolves: async () => false,
    search: async () => ({ urls: ["https://rosies-bristol.example/"], claimed: null, summary: "", provider: "test" }), fetchPage: async (url) => page(ownedHtml, url) });
  assert.equal(ownSite.verdict, "owned", "a business's own domain is never an upgrade lead");
});
