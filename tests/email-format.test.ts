import assert from "node:assert/strict";
import { test } from "node:test";
import { formatEmailBody, templateDraft } from "../lib/outreach";

test("a one-paragraph AI email is laid out like a professional email, words unchanged", () => {
  const raw = "Hi, I came across 5 Star Kutz Barber Shop in Lansing and noticed you are currently using a Facebook page instead of a dedicated website. " +
    "I build simple, mobile-friendly websites for local and international businesses. I would be happy to make you a free, no-obligation preview " +
    "showing your services, hours, location and booking details. If you like it, most sites are $100–$300 USD one-time payment, agreed upfront, " +
    "and you only pay once you have reviewed the finished site and you are happy. Would you be open to taking a look at a free preview?\n\nChris\nRealtech Labs";
  const formatted = formatEmailBody(raw);
  const parts = formatted.split("\n\n");
  assert.equal(parts[0], "Hi,", "greeting on its own line");
  assert.equal(parts.at(-2), "Would you be open to taking a look at a free preview?", "the question stands alone");
  assert.equal(parts.at(-1), "Best regards,\nChris\nRealtech Labs", "sign-off with the signature below");
  assert.ok(parts.length >= 5, "short paragraphs instead of one block");
  assert.equal(formatted.replace(/\s+/g, " ").replace("Best regards, ", ""), raw.replace(/\s+/g, " "), "no words added or removed except the sign-off");
});

test("emails that are already laid out stay the same", () => {
  const good = "Hi Ace team,\n\nI noticed you only have a Facebook page.\n\nWould you like a few examples?\n\nThanks,\nSam\nSam Sites";
  assert.equal(formatEmailBody(good), good);
  assert.equal(formatEmailBody(formatEmailBody(good)), good, "formatting twice changes nothing");
  const template = templateDraft({ name: "Rosie's Bakery", city: "Bristol", category: "bakery", verdict: "no_website_found", website: null,
    listedWebsite: null, checkedAt: null, senderName: "Sam", senderBusiness: "Sam Sites", offer: "" }).body;
  assert.equal(formatEmailBody(template), template);
});
