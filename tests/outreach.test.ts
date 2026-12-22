import assert from "node:assert/strict";
import { test } from "node:test";
import { decrypt, encrypt } from "../lib/crypto";
import { checkEligibility, type EligibilityInput } from "../lib/eligibility";
import { buildMime } from "../lib/gmail";
import { aiFacts, categoryFor, detailFor, detailLabels, specificNoun, complianceFooter, draftProblem, generateDraft, greetingOf, greetingOptions, subjectOptions, templateDraft, withOpening } from "../lib/outreach";

const base: EligibilityInput = {
  country: "US", reviewStatus: "qualified", websiteVerdict: "no_website_found", entityType: "unknown",
  contact: { status: "source_listed", source: "listing", noMarketingNotice: false }, suppressed: false,
  sender: { senderName: "Sam", businessName: "Sam Sites", postalAddress: "1 Main St, Albany NY" }, confirmedPublication: false,
};

test("applies country-specific outreach rules", () => {
  assert.equal(checkEligibility(base).eligible, true);
  assert.equal(checkEligibility({ ...base, reviewStatus: "new" }).eligible, false);
  assert.equal(checkEligibility({ ...base, suppressed: true }).eligible, false);
  assert.equal(checkEligibility({ ...base, contact: { ...base.contact!, noMarketingNotice: true } }).eligible, false);
  const confirmed = checkEligibility({ ...base, confirmedWebsite: "https://ggsfloral.com/" });
  assert.equal(confirmed.eligible, false, "a website you confirmed blocks the new-website offer");
  assert.match(confirmed.blockers.join(" "), /official website \(https:\/\/ggsfloral.com\/\)/);
  assert.equal(checkEligibility({ ...base, websiteVerdict: "owned" }).eligible, checkEligibility(base).eligible, "an automatic match alone is only a warning");
  assert.equal(checkEligibility({ ...base, sender: { ...base.sender, postalAddress: "" } }).eligible, false);
  assert.equal(checkEligibility({ ...base, sender: { ...base.sender, businessName: "" } }).eligible, true, "you can email as an individual");
  assert.equal(checkEligibility({ ...base, country: "GB" }).eligible, false);
  assert.equal(checkEligibility({ ...base, country: "GB", entityType: "corporate" }).eligible, true);
  for (const country of ["CA", "AU"]) {
    assert.equal(checkEligibility({ ...base, country }).eligible, false);
    assert.equal(checkEligibility({ ...base, country, confirmedPublication: true }).eligible, true);
  }
  assert.ok(checkEligibility({ ...base, websiteVerdict: "owned" }).warnings.length > 0);
});

test("encrypts tokens with authenticated encryption", () => {
  process.env.LEADHUNTER_SECRET = "x".repeat(40);
  const sealed = encrypt("refresh-token");
  assert.notEqual(sealed, "refresh-token");
  assert.equal(decrypt(sealed), "refresh-token");
  const tampered = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA");
  assert.throws(() => decrypt(tampered));
});

test("builds safe MIME with unsubscribe headers and no header injection", () => {
  const raw = Buffer.from(buildMime({ from: "me@example.org", fromName: "Sam — Sites", to: "x@example.org\r\nBcc: victim@example.org",
    subject: "Hello\r\nBcc: other@example.org", body: "Hi there", html: "<p>Hi there</p>" }), "base64url").toString();
  assert.doesNotMatch(raw, /\r\nBcc:/);
  assert.match(raw, /List-Unsubscribe: <mailto:me@example\.org\?subject=unsubscribe>/, "mail apps' Unsubscribe button emails you, not the app");
  assert.doesNotMatch(raw, /https?:\/\//, "no link to the app anywhere in the email");
  assert.match(raw, /Content-Type: multipart\/alternative[\s\S]*text\/plain[\s\S]*text\/html/, "plain text and HTML versions");
  assert.match(raw, /From: =\?UTF-8\?B\?/);
});

test("drafts are grounded in verified facts and fall back to templates without AI", async () => {
  const facts = { name: "Rosie's Bakery", city: "Bristol", category: "bakery", verdict: "third_party_only", website: null,
    listedWebsite: "https://www.facebook.com/rosies", checkedAt: "2026-11-18T00:00:00Z", senderName: "Sam", senderBusiness: "Sam Sites", offer: "" };
  const draft = await generateDraft(facts);
  assert.equal(draft.generatedBy, "template");
  assert.match(draft.body, /only page I could find for you was on Facebook rather/);
  assert.match(templateDraft({ ...facts, verdict: "no_website_found" }).body, /couldn't find a website/);
  assert.match(complianceFooter({ senderName: "Sam", businessName: "Sam Sites", postalAddress: "1 Main St" }), /Sam, Sam Sites\n1 Main St/);
  const personal = complianceFooter({ senderName: "Sam", businessName: "", postalAddress: "PO Box 12, Austin TX" });
  assert.equal(personal, '\n\n--\nSam\nPO Box 12, Austin TX\nNot interested? Reply "Unsubscribe" and I won\'t email you again.');
  const { htmlEmail } = await import("../lib/outreach");
  const html = htmlEmail("Hi <team>,\n\nLine two\nmore", { senderName: "Sam", businessName: "", postalAddress: "PO Box 12", email: "me@example.org" });
  assert.match(html, /<p>Hi &lt;team&gt;,<\/p>\n<p>Line two<br>more<\/p>/);
  assert.match(html, /<a href="mailto:me@example\.org\?subject=Unsubscribe"[^>]*>Unsubscribe<\/a>/, "a clickable Unsubscribe link that emails you");
  assert.doesNotMatch(html, /https?:\/\//);
});

test("new-website emails always close with the rotating 'website I missed' line; upgrade emails do not", async () => {
  const { closingLine, missedWebsiteLines, plainOptOutLine, htmlEmail } = await import("../lib/outreach");
  const seen = new Set<string>();
  for (let index = 0; index < 40; index++) {
    const line = closingLine("no_website_found", "message-" + index);
    assert.ok((missedWebsiteLines as readonly string[]).includes(line));
    assert.match(line, /missed/);
    assert.match(line, /"Unsubscribe"/);
    seen.add(line);
  }
  assert.ok(seen.size >= 3, "the wording rotates");
  assert.equal(closingLine("third_party_only", "abc"), closingLine("third_party_only", "abc"), "the same message always gets the same line");
  assert.equal(closingLine("upgrade", "abc"), plainOptOutLine);
  const line = closingLine("no_website_found", "m1");
  const sender = { senderName: "Sam", businessName: "", postalAddress: "Worldwide" };
  assert.ok(complianceFooter(sender, line).endsWith(line), "the line is the last line of the plain-text email");
  assert.ok(htmlEmail("Hi", { ...sender, email: "me@example.org" }, line).includes(line.replace(/"/g, "&quot;").replace(/'/g, "'")));
});

test("AI drafts try free providers in order and fall back to the template", async () => {
  const facts = { name: "Rosie's Bakery", city: "Bristol", category: "bakery", verdict: "no_website_found", website: null,
    listedWebsite: null, checkedAt: null, senderName: "Sam", senderBusiness: "Sam Sites", offer: "" };
  const good = JSON.stringify({ subject: "A website for Rosie's Bakery", body: "Hi Rosie's Bakery team, I couldn't find a website for your bakery in Bristol. Would you like to see a few examples?" });
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.OPENROUTER_API_KEY = "test-openrouter";
  const calls: string[] = [];
  const geminiFails: typeof fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("googleapis")) return new Response("quota", { status: 429 });
    return Response.json({ choices: [{ message: { content: "Here you go:\n" + good } }] });
  };
  const draft = await generateDraft(facts, geminiFails);
  assert.equal(draft.generatedBy, "ai");
  assert.match(draft.subject, /Rosie/);
  assert.ok(calls[0].includes("generativelanguage.googleapis.com") && calls[1].includes("openrouter.ai"));

  const geminiWorks: typeof fetch = async () => Response.json({ candidates: [{ content: { parts: [{ text: good }] } }] });
  assert.equal((await generateDraft(facts, geminiWorks)).generatedBy, "ai");

  const allFail: typeof fetch = async () => new Response("down", { status: 503 });
  assert.equal((await generateDraft(facts, allFail)).generatedBy, "template");
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
});

test("Telegram reports a clear reason when a message fails", async () => {
  const { sendTelegram } = await import("../lib/telegram");
  process.env.TELEGRAM_BOT_TOKEN = " 123456789:AAAbbbCCCdddEEEfffGGGhhh_iii \n";
  process.env.TELEGRAM_CHAT_ID = "987654321\n";
  let sent = "";
  assert.deepEqual(await sendTelegram("hi", async (url) => { sent = String(url); return Response.json({ ok: true }); }), { ok: true });
  assert.match(sent, /bot123456789:AAAbbbCCCdddEEEfffGGGhhh_iii\/sendMessage$/);
  const notFound = await sendTelegram("hi", async () => Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }));
  assert.ok(!notFound.ok && /chat not found.*press Start/.test(notFound.reason));
  process.env.TELEGRAM_CHAT_ID = "@me";
  const badChat = await sendTelegram("hi", async () => { throw new Error("must not call"); });
  assert.ok(!badChat.ok && /only digits/.test(badChat.reason));
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
});

test("configuration values tolerate pasted spaces, line breaks and quotes", async () => {
  const { adminId, supabaseKey, supabaseUrl } = await import("../lib/env");
  process.env.LEADHUNTER_ADMIN_ID = ' "645A0A2C-9109-4B76-8746-3A67661BA1A1"\n';
  process.env.NEXT_PUBLIC_SUPABASE_URL = " https://example.supabase.co/ \n";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_x \n";
  assert.equal(adminId(), "645a0a2c-9109-4b76-8746-3a67661ba1a1");
  assert.equal(supabaseUrl(), "https://example.supabase.co");
  assert.equal(supabaseKey(), "sb_publishable_x");
  for (const name of ["LEADHUNTER_ADMIN_ID", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]) delete process.env[name];
});

test("opt-outs by email are recognised in replies and in the inbox", async () => {
  const { inboxUnsubscribes, threadState, unsubscribeSubject } = await import("../lib/gmail");
  for (const subject of ["Unsubscribe", "unsubscribe", "Re: Quick question — unsubscribe", "STOP", "Re: stop", "Please remove me", "opt out"]) {
    assert.ok(unsubscribeSubject.test(subject), subject);
  }
  for (const subject of ["Re: Quick question about Gg's Floral", "Stop by our shop", "Bus stop flowers"]) assert.ok(!unsubscribeSubject.test(subject), subject);

  const thread = (subject: string) => (async () => new Response(JSON.stringify({ messages: [
    { payload: { headers: [{ name: "From", value: "Me <me@example.org>" }, { name: "Subject", value: "Quick question" }] } },
    { payload: { headers: [{ name: "From", value: "Owner <owner@shop.example>" }, { name: "Subject", value: subject }] } }] }))) as unknown as typeof fetch;
  assert.equal(await threadState("t", "th", "me@example.org", thread("Re: Quick question")), "replied");
  assert.equal(await threadState("t", "th", "me@example.org", thread("Unsubscribe")), "unsubscribed");

  const { asksToUnsubscribe } = await import("../lib/gmail");
  assert.equal(asksToUnsubscribe("Re: A dedicated website for 108 Nail Bar", "Unsubscribe On Fri, Nov 20, 2026 at 3:23 PM Chris wrote: Hi 108 Nail Bar team"), true,
    "a reply whose text starts with Unsubscribe counts");
  assert.equal(asksToUnsubscribe("Re: A dedicated website", "Sounds good! On Fri, Nov 20 Chris wrote: ... Not interested? Reply &quot;Unsubscribe&quot;"), false,
    "our own footer in the quoted text never counts");
  assert.equal(asksToUnsubscribe("Re: hello", "Please stop emailing me"), true);

  const now = Date.now();
  const part = (id: string, from: string, subject: string, date: number) => `--batch_x\r\nContent-Type: application/http\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n` +
    JSON.stringify({ id, internalDate: String(date), payload: { headers: [{ name: "From", value: from }, { name: "Subject", value: subject }] } }) + "\r\n";
  const calls: string[] = [];
  const queries: string[] = [];
  const inbox = (async (url: string) => {
    calls.push(url.split("?")[0]);
    if (url.includes("/messages?")) queries.push(new URL(url).searchParams.get("q") ?? "");
    if (url.includes("/messages?")) return new Response(JSON.stringify({ messages: [{ id: "1" }, { id: "2" }, { id: "3" }], nextPageToken: "more" }));
    return new Response(part("1", "Shop Owner <Owner@Shop.example>", "unsubscribe", now - 1000) + part("2", "friend@example.org", "Lunch?", now - 2000) +
      part("3", "old@example.org", "unsubscribe", now - 90 * 86_400_000) + "--batch_x--");
  }) as typeof fetch;
  assert.deepEqual(await inboxUnsubscribes("t", now - 60 * 86_400_000, 3, inbox), ["owner@shop.example"], "only recent opt-outs, address normalised");
  assert.deepEqual(calls, ["https://gmail.googleapis.com/gmail/v1/users/me/messages", "https://gmail.googleapis.com/batch/gmail/v1"],
    "stops paging once messages are older than the window; one batch request per page");
  assert.match(queries[0], /^in:inbox after:\d+ \{unsubscribe stop "remove me" "opt out" optout\}$/,
    "Gmail search narrows the inbox to opt-out words first, so a big inbox stays cheap to check");
});

test("upgrade leads get an upgrade email that names specific improvements, never 'no website'", async () => {
  const facts = { name: "20K Cutz", city: "Phoenix", category: "barber", verdict: "upgrade", website: "https://20kcutz.square.site/", listedWebsite: null,
    checkedAt: null, senderName: "Chris", senderBusiness: "", offer: "", improvements: ["Customers can't book an appointment online.", "Opening hours aren't shown."] };
  const draft = templateDraft(facts);
  assert.match(draft.body, /20kcutz\.square\.site/);
  assert.match(draft.body, /- Customers can't book an appointment online\n- Opening hours aren't shown/);
  assert.doesNotMatch(draft.subject + draft.body, /couldn't find|no website/i);
  process.env.GEMINI_API_KEY = "test";
  const lying = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text:
    '{"subject":"A website for 20K Cutz","body":"Hi, I couldn\'t find a website for 20K Cutz in Phoenix, so I would love to build one for you soon."}' }] } }] }))) as unknown as typeof fetch;
  const result = await generateDraft(facts, lying);
  delete process.env.GEMINI_API_KEY;
  assert.equal(result.generatedBy, "template", "an AI draft claiming there is no website is thrown away");
  assert.doesNotMatch(result.body, /couldn't find/i);
});

test("subjects and greetings rotate, and regenerating always picks new ones", async () => {
  const facts = { name: "Chauncy's Automotive", city: "Dover", category: "car repair", verdict: "no_website_found", website: null,
    listedWebsite: null, checkedAt: null, senderName: "Chris", senderBusiness: "Realtech Labs", offer: "" };
  const subjects = new Set<string>(); const openings = new Set<string>();
  for (let index = 0; index < 40; index++) {
    const draft = await generateDraft(facts, undefined, false, undefined, () => (index * 0.137) % 1);
    subjects.add(draft.subject); openings.add(greetingOf(draft.body));
    assert.equal(draft.body.match(/^(Hi|Hello|Good day)/gm)?.length, 1, "exactly one greeting");
    assert.ok(greetingOptions(facts.name).includes(draft.body.split("\n\n")[0]), "the greeting is on its own line");
  }
  assert.equal(subjects.size, subjectOptions(facts).length, "every subject is used");
  assert.equal(openings.size, greetingOptions(facts.name).length, "every greeting is used");

  // Regenerating: never the same subject or greeting as the draft before it.
  let previous = await generateDraft(facts);
  for (let round = 0; round < 25; round++) {
    const next = await generateDraft(facts, undefined, true, previous);
    assert.notEqual(next.subject, previous.subject);
    assert.notEqual(greetingOf(next.body), greetingOf(previous.body));
    previous = next;
  }

  // An AI body's own greeting is replaced, whether on its own line or run into the first sentence.
  for (const body of ["Hi Chauncy's Automotive team,\n\nI noticed you have no website.", "Hello there, I noticed you have no website."]) {
    const opened = withOpening({ subject: "x", body }, facts, undefined, () => 0.99);
    assert.equal(opened.body, "Hi there,\n\nI noticed you have no website.");
  }
  // Website-upgrade emails keep subjects about improving their site.
  for (const subject of subjectOptions({ name: "Ace", verdict: "upgrade" })) assert.doesNotMatch(subject, /^(Website for|A simple website)/);
});

test("follow-up wording: your approved texts, rotating, one greeting, no business name in the greeting", async () => {
  const { followUpDraft, followUpSubject } = await import("../lib/followups");
  const base = { businessName: "Chauncy's Automotive", rootSubject: "Website for Chauncy's Automotive", senderName: "Chris", senderBusiness: "Realtech Labs" };
  const first = new Set<string>(); const second = new Set<string>();
  for (let index = 0; index < 30; index++) {
    const one = followUpDraft({ ...base, step: 1 }, () => (index * 0.137) % 1);
    first.add(one.body.split("\n\n")[1]);
    assert.match(one.body.split("\n\n")[0], /^(Hi there|Hello|Good day),$/);
    assert.equal(one.subject, "Re: Website for Chauncy's Automotive");
    second.add(followUpDraft({ ...base, step: 2 }, () => (index * 0.137) % 1).body.split("\n\n")[1]);
  }
  assert.equal(first.size, 3, "three Follow-up 1 versions");
  assert.equal(second.size, 3, "three Follow-up 2 versions");
  assert.ok([...first].some((text) => text.includes("I wanted to follow up on my previous email about helping Chauncy's Automotive establish a professional online presence.")));
  assert.equal(followUpSubject("RE: hello"), "RE: hello");
});

test("drafts never repeat a business type the business's own name contradicts", () => {
  assert.equal(categoryFor("48th Street Tanning Salon", "laundry"), "", "a tanning salon is not a laundry");
  assert.equal(categoryFor("A Twist of Lemon Boutique", "florist"), "");
  assert.equal(categoryFor("A to Z Auto", "car repair"), "car repair");
  assert.equal(categoryFor("Rosie's", "car_repair"), "car repair", "codes become plain words");
  assert.equal(categoryFor("Sue's Place Barber & Beauty", "hairdresser"), "hairdresser");
  const facts = { name: "48th Street Tanning Salon", city: "Murray", category: "laundry", verdict: "no_website_found", website: null,
    listedWebsite: null, checkedAt: null, senderName: "Sam", senderBusiness: "", offer: "" };
  assert.match(templateDraft(facts).body, /couldn't find a website for your business in Murray/);
  assert.match(templateDraft({ ...facts, name: "A to Z Auto", category: "car repair" }).body, /your car repair shop in Murray/);
  assert.doesNotMatch(templateDraft(facts).body, /laundry/);
});

test("the AI is given one correct, natural sentence about the business, with no codes or web addresses", () => {
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const facts = { name: "9 Twenty Cafe", city: "Lincoln", category: "cafe", verdict: "third_party_only", website: "https://www.facebook.com/103475212504301",
    listedWebsite: null, checkedAt: recent, senderName: "Sam", senderBusiness: "Sam Sites", offer: "Websites from $100." };
  assert.equal(aiFacts(facts).observation, "I came across 9 Twenty Cafe in Lincoln, but the only page I could find for you was on Facebook rather than your own website.");
  assert.doesNotMatch(JSON.stringify(aiFacts(facts)), /third_party_only|https?:|facebook\.com/, "no codes or links for the AI to copy");
  assert.match(aiFacts({ ...facts, city: "Town of Monico" }).observation, /in Monico, but/, "'Town of' is dropped");
  const noPage = { ...facts, website: null };
  assert.equal(aiFacts(noPage).observation, "I came across 9 Twenty Cafe in Lincoln, but I couldn't find a website of your own.");
  const shop = { ...facts, name: "One Way Auto Body", city: "Grants Pass", category: "car repair", verdict: "no_website_found", website: null };
  assert.equal(aiFacts(shop).observation, "I was looking for One Way Auto Body online and couldn't find a website for your car repair shop in Grants Pass.");
  const down = { ...facts, verdict: "unreachable", website: null, listedWebsite: "https://www.kublaikhanatx.com/" };
  assert.equal(aiFacts(down).observation, `When I tried to visit your website on ${new Date(recent).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}, it didn't load.`);
  assert.equal(aiFacts({ ...down, checkedAt: "2026-01-01T00:00:00Z" }).observation, "When I tried to visit your website recently, it didn't load.", "an old check is 'recently'");
  assert.match(templateDraft(down).body, /When I tried to visit kublaikhanatx\.com on /, "the template names the address it tried");
});

test("AI drafts that break a rule are thrown away", () => {
  const base = { name: "Kublai Khan", city: "Austin", category: "restaurant", verdict: "unreachable", website: null, listedWebsite: "https://www.kublaikhanatx.com/",
    checkedAt: "2026-12-01T00:00:00Z", senderName: "Sam", senderBusiness: "Sam Sites", offer: "See my work at samsites.com." };
  const ok = { subject: "An idea for Kublai Khan", body: "Hi,\n\nWhen I checked recently, your website did not load.\n\nSee my work at samsites.com.\n\nWould you like a preview?" };
  assert.equal(draftProblem(ok, base), null, "your own address from the offer is allowed");
  assert.match(draftProblem({ ...ok, body: "I tried https://www.kublaikhanatx.com/ and it failed." }, base) ?? "", /web address/);
  assert.match(draftProblem({ ...ok, body: "Your website kublaikhanatx.com is down." }, base) ?? "", /web address/);
  assert.match(draftProblem({ ...ok, body: "Your website appears to be unreachable right now." }, base) ?? "", /right now/);
  assert.match(draftProblem({ ...ok, body: "Hi [Business], your site is down." }, base) ?? "", /placeholder/);
  const social = { ...base, verdict: "third_party_only", website: "https://www.facebook.com/1", listedWebsite: null };
  assert.equal(draftProblem({ ...ok, body: "I noticed you rely on a Facebook page." }, social), null);
  assert.match(draftProblem({ ...ok, body: "I noticed you rely on an Instagram page." }, social) ?? "", /instagram/);
  assert.match(draftProblem({ ...ok, body: "I saw your Facebook page." }, { ...base, verdict: "no_website_found", listedWebsite: null }) ?? "", /facebook/);
  const tanning = { ...base, name: "48th Street Tanning Salon", category: "laundry", verdict: "no_website_found", listedWebsite: null };
  assert.match(draftProblem({ ...ok, body: "A website for your laundry services in Murray." }, tanning) ?? "", /laundry/);
});

test("a rejected AI draft goes to the next provider, then the template", async () => {
  const facts = { name: "Taco More", city: "Austin", category: "restaurant", verdict: "unreachable", website: null, listedWebsite: "http://www.tacomoreatx.com/",
    checkedAt: "2026-12-01T00:00:00Z", senderName: "Sam", senderBusiness: "", offer: "" };
  process.env.GEMINI_API_KEY = "test";
  process.env.OPENROUTER_API_KEY = "test";
  const bad = JSON.stringify({ subject: "An idea for Taco More", body: "Hi,\n\nYour website http://www.tacomoreatx.com/ isn't working right now.\n\nWould you like a new one?" });
  const good = JSON.stringify({ subject: "An idea for Taco More", body: "Hi,\n\nWhen I checked on December 1, your website did not load.\n\nWould you like to see a simple new one?" });
  const prompts: string[] = [];
  const geminiBad: typeof fetch = async (url, init) => {
    prompts.push(String(init?.body));
    return String(url).includes("googleapis") ? Response.json({ candidates: [{ content: { parts: [{ text: bad }] } }] })
      : Response.json({ choices: [{ message: { content: good } }] });
  };
  const draft = await generateDraft(facts, geminiBad);
  assert.equal(draft.generatedBy, "ai");
  assert.match(draft.body, /When I checked on December 1/);
  assert.doesNotMatch(prompts[0], /unreachable"|tacomoreatx/, "the AI sees the finding in words and no web address");
  const bothBad: typeof fetch = async (url) => String(url).includes("googleapis") ? Response.json({ candidates: [{ content: { parts: [{ text: bad }] } }] })
    : Response.json({ choices: [{ message: { content: bad } }] });
  const fallback = await generateDraft(facts, bothBad);
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  assert.equal(fallback.generatedBy, "template");
  assert.match(fallback.body, /When I tried to visit tacomoreatx\.com recently, it didn't load\./);
});

test("richer drafts: the most precise kind of business the map records, checked against the name and the category", () => {
  const noun = (name: string, category: string, details: Record<string, unknown>) => specificNoun({ name, category, details });
  assert.equal(noun("Taco More", "restaurant", { cuisine: ["mexican"] }), "Mexican restaurant");
  assert.equal(noun("Al Wadi Coffeehouse", "cafe", { overture_category: "middle_eastern_restaurant" }), "Middle Eastern cafe");
  assert.equal(noun("Tony's", "fast_food", { cuisine: ["pizza"] }), "pizza place");
  assert.equal(noun("El GTO Tires", "car_repair", { shop: "tyres" }), "tire shop");
  assert.equal(noun("A&M Nails Spa", "beauty_salon", { beauty: "nails" }), "nail salon");
  assert.equal(noun("48th Street Tanning Salon", "laundry", { overture_category: "tanning_salon" }), "tanning salon", "Overture corrects a wrong map category");
  assert.equal(noun("Joe's Auto", "car_repair", { overture_category: "mexican_restaurant" }), "car repair shop", "a mismatched Overture record is ignored");
  assert.equal(noun("Plain Cafe", "cafe", {}), "cafe");
  assert.equal(noun("Rosie's", "restaurant", { cuisine: ["curry_house_unknown"] }), "restaurant", "unknown cuisines are not used");
});

test("richer drafts: one sentence on what a website could show, only from what is recorded", () => {
  const base = { name: "Taco More", category: "restaurant", verdict: "no_website_found" };
  assert.equal(detailFor({ ...base, details: { cuisine: ["mexican"], takeaway: true, delivery: true, hours: true } }),
    "A simple website could put your menu, takeaway options, delivery options and opening hours in front of people searching nearby on their phones.");
  assert.equal(detailFor({ ...base, details: {} }), "A simple website could put your menu in front of people searching nearby on their phones.");
  assert.equal(detailFor({ ...base, verdict: "unreachable", details: { takeaway: true } }), "", "not for a business that has a website");
  assert.equal(detailFor({ name: "El GTO Tires", category: "car_repair", verdict: "third_party_only", details: { hours: true } }),
    "A simple website could show your services and opening hours to drivers looking for help nearby.");
  assert.equal(detailFor({ name: "Bob's Plumbing", category: "plumber", verdict: "no_website_found", details: {} }), "", "nothing recorded, nothing said");
  assert.deepEqual(detailLabels({ cuisine: ["mexican"], shop: "tyres", takeaway: true, hours: true }), ["Mexican cuisine", "tire shop", "takeaway", "lists opening hours"]);
});

test("richer drafts: the AI may not add dishes, services or opening times the map does not record", () => {
  const facts = { name: "Taco More", city: "Salem", category: "restaurant", verdict: "no_website_found", website: null, listedWebsite: null, checkedAt: null,
    senderName: "Sam", senderBusiness: "", offer: "I build websites.", details: { cuisine: ["mexican"], takeaway: true } };
  assert.match(aiFacts(facts).observation, /your Mexican restaurant in Salem/);
  assert.match(aiFacts(facts).detail, /your menu and takeaway options/);
  const ok = { subject: "Taco More", body: "Hi,\n\nI couldn't find a website for your Mexican restaurant in Salem. A site could show your menu and takeaway options.\n\nInterested?" };
  assert.equal(draftProblem(ok, facts), null);
  assert.match(draftProblem({ ...ok, body: ok.body + " Your pizza looks great." }, facts) ?? "", /pizza/);
  assert.match(draftProblem({ ...ok, body: ok.body + " Show your delivery area." }, facts) ?? "", /delivery/);
  assert.match(draftProblem({ ...ok, body: ok.body + " Show your patio too." }, facts) ?? "", /patio/);
  assert.match(draftProblem({ ...ok, body: ok.body + " Open until 9pm." }, facts) ?? "", /opening times/);
  assert.equal(draftProblem({ ...ok, body: ok.body + " Happy to chat over coffee, and I can deliver a preview this week." }, facts), null);
  assert.equal(draftProblem({ subject: "x", body: "Hi,\n\nYour nail salon could list gel polish colors.\n\nInterested?" },
    { ...facts, name: "A&M Nails", category: "beauty_salon", details: { beauty: "nails" } }), null);
  assert.match(templateDraft(facts).body, /your Mexican restaurant in Salem\. A simple website could put your menu and takeaway options in front of/);
});
