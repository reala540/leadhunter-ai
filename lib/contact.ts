// Ready-to-use words for contacting a business by phone or social message, built from the
// facts the app verified and your offer in Settings. Nothing here is sent automatically.

export const channelLabels = { phone: "Phone call", social: "Facebook / social message", email: "Email", in_person: "In person", other: "Other" } as const;
export const outcomeLabels = {
  no_answer: "No answer", voicemail: "Left a voicemail", sent: "Message sent", call_back: "Call back later",
  interested: "Interested", not_interested: "Not interested", wrong_number: "Wrong number / wrong business",
  do_not_contact: "Asked not to be contacted",
} as const;
// Which outcomes make sense for each channel.
export const channelOutcomes: Record<keyof typeof channelLabels, (keyof typeof outcomeLabels)[]> = {
  phone: ["no_answer", "voicemail", "call_back", "interested", "not_interested", "wrong_number", "do_not_contact"],
  social: ["sent", "interested", "not_interested", "do_not_contact"],
  email: ["sent", "interested", "not_interested", "do_not_contact"],
  in_person: ["interested", "not_interested", "call_back", "do_not_contact"],
  other: ["sent", "interested", "not_interested", "do_not_contact"],
};

export interface ScriptFacts {
  name: string; city: string; category: string; verdict: string; senderName: string; senderBusiness: string; offer: string;
}

const observation = (facts: ScriptFacts) => ({
  no_website_found: `I was looking for ${facts.name} online and couldn't find a website for you`,
  third_party_only: `I found your page on social media, but I couldn't find a website of your own`,
  unreachable: `I noticed the website listed for ${facts.name} isn't loading at the moment`,
  parked: `I noticed the website address listed for ${facts.name} isn't showing your business`,
}[facts.verdict] ?? `I came across ${facts.name} while looking at local ${facts.category} businesses in ${facts.city}`);

const shortOffer = (facts: ScriptFacts) => facts.offer ||
  "I build simple, mobile-friendly websites for local businesses, and I can make you a free preview so you can see how yours could look.";

export function callScript(facts: ScriptFacts) {
  const me = facts.senderName || "[your name]";
  return [
    `Hi, is this ${facts.name}? My name is ${me}${facts.senderBusiness ? " from " + facts.senderBusiness : ""}. Do you have a minute?`,
    `${observation(facts)}.`,
    shortOffer(facts),
    "Would you like me to put together a free preview for you? There's no obligation.",
    "If yes: take the best email or phone number to send the preview to, and log the call as Interested.",
    "If no: thank them, and log the call as Not interested. If they ask not to be contacted again, log that so the app never contacts them again.",
    "No answer: leave a short voicemail with your name, number and the free preview offer, then log Voicemail.",
  ].join("\n\n");
}

export function socialMessage(facts: ScriptFacts) {
  const me = facts.senderName || "[your name]";
  return [
    `Hi ${facts.name} team! ${observation(facts)}.`,
    shortOffer(facts),
    `Would you like me to send you a free preview? No obligation at all. Thanks, ${me}${facts.senderBusiness ? " — " + facts.senderBusiness : ""}`,
  ].join("\n\n");
}

export function isFacebook(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.com" || host === "m.me";
  } catch {
    return false;
  }
}

export function socialLabel(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    return { "facebook.com": "Facebook", "instagram.com": "Instagram", "tiktok.com": "TikTok", "x.com": "X", "twitter.com": "X",
      "linkedin.com": "LinkedIn", "yelp.com": "Yelp" }[host] ?? host;
  } catch {
    return "Profile";
  }
}
