import { z } from "zod";

// What the map records about a business beyond its contacts (OpenStreetMap tags and Overture Maps' category).
export type BusinessDetails = { cuisine?: string[]; shop?: string; craft?: string; beauty?: string; takeaway?: boolean; delivery?: boolean;
  outdoor_seating?: boolean; drive_through?: boolean; hours?: boolean; overture_category?: string };

export interface DraftFacts {
  name: string; city: string; category: string; verdict: string; website: string | null; listedWebsite: string | null;
  checkedAt: string | null; senderName: string; senderBusiness: string; offer: string;
  // Website-upgrade leads: the specific improvements found on their free-builder site.
  improvements?: string[];
  details?: BusinessDetails;
}

const host = (url: string | null) => { try { return url ? new URL(url).hostname.replace(/^www\./, "") : ""; } catch { return ""; } };

// "facebook.com" reads better as "Facebook" in an email.
const platforms: Record<string, string> = { "facebook.com": "Facebook", "m.facebook.com": "Facebook", "instagram.com": "Instagram", "yelp.com": "Yelp",
  "tiktok.com": "TikTok", "linktr.ee": "Linktree", "tripadvisor.com": "Tripadvisor", "nextdoor.com": "Nextdoor", "x.com": "X", "twitter.com": "X",
  "business.site": "a Google Business page", "g.page": "a Google Business page", "linkedin.com": "LinkedIn", "youtube.com": "YouTube" };
export const platformName = (url: string | null) => { const domain = host(url); return platforms[domain] ?? domain; };

// The kind of business from the map data, in plain words ("car_repair" -> "car repair"). Map data is sometimes wrong
// ("48th Street Tanning Salon" listed as a laundry): when the business's own name says it is something else, the
// category is left out rather than repeated in the email.
const nameKinds: [RegExp, RegExp][] = [
  [/\btann(ing)?\b|\bnails?\b|\bspa\b|\bsalon\b|\bbeauty\b|\blash(es)?\b|\bbrows?\b/i, /beauty|hair|barber|nail|spa|salon|tann|massage|cosmetic/i],
  [/\bbarber|\bhair\b|\bcutz?\b|\bcuts\b/i, /hair|barber|beauty|salon/i],
  [/\bauto\b|\bautomotive\b|\bcollision\b|\btires?\b|\btyres?\b|\bmuffler|\bbody shop|\btransmission/i, /car|auto|tyre|tire|vehicle|motor/i],
  [/\bpizza|\btaco|\bgrill\b|\bburgers?\b|\bkitchen\b|\bdiner\b|\bbbq\b|\bsushi\b|\bwings?\b|\bcafe\b|\bcoffee\b|\bbakery\b|\bdeli\b|\bpub\b|\btavern\b|\bsaloon\b/i,
    /restaurant|food|cafe|coffee|bakery|pub|bar|confection|deli|butcher|ice cream|pastry/i],
  [/\blaundr|\bcleaners\b|\blaundromat/i, /laundry|dry clean/i],
  [/\bflorist|\bflowers?\b|\bfloral\b/i, /florist|garden/i],
  [/\bdental\b|\bdentist|\borthodont/i, /dentist|doctor|clinic/i],
  [/\bvet\b|\bveterinar|\banimal hospital|\bpet\b/i, /veterinar|pet|animal/i],
  [/\bboutique\b|\bapparel\b|\bclothing\b|\bsneakers?\b|\bfashion\b/i, /cloth|boutique|fashion|shoe|tailor|gift/i],
  [/\bfitness\b|\bgym\b|\byoga\b|\bcrossfit\b|\bpilates\b/i, /fitness|gym|sport|yoga/i],
  [/\btattoo/i, /tattoo/i],
];
export function categoryFor(name: string, category: string) {
  const plain = (category ?? "").replace(/_/g, " ").trim();
  if (!plain) return "";
  for (const [named, fits] of nameKinds) if (named.test(name) && !fits.test(plain)) return "";
  return plain;
}
const friendlyDay = (value: string | null) => value ? new Date(value).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }) : "";

// What to call the business in a sentence ("your car repair shop", not "your car repair").
const nouns: Record<string, string> = {
  "car repair": "car repair shop", "veterinary": "veterinary clinic", "hairdresser": "hair salon", "barber": "barbershop", "tailor": "tailor shop",
  "plumber": "plumbing business", "painter": "painting business", "electrician": "electrical business", "carpenter": "carpentry business",
  "clothes": "clothing store", "fast food": "restaurant", "florist": "flower shop", "dentist": "dental practice", "butcher": "butcher shop",
  "laundry": "laundry", "car wash": "car wash", "beauty salon": "beauty salon", "restaurant": "restaurant", "cafe": "cafe", "bakery": "bakery",
  "pub": "pub", "bar": "bar", "gym": "gym", "shoes": "shoe store", "jewelry": "jewelry store", "optician": "optician", "pharmacy": "pharmacy",
};
export function businessNoun(name: string, category: string) {
  const kind = categoryFor(name, category);
  if (!kind) return "business";
  return nouns[kind] ?? (/(shop|store|salon|studio|clinic|business|service)s?$/.test(kind) ? kind : kind + " business");
}
// ---------- Details from the map: a precise kind of business, and what a website could show ----------
const nationalities = new Set(["american", "mexican", "italian", "chinese", "thai", "indian", "japanese", "korean", "vietnamese", "greek", "french",
  "mediterranean", "middle_eastern", "caribbean", "cuban", "peruvian", "salvadoran", "ethiopian", "lebanese", "turkish", "spanish", "german",
  "irish", "filipino", "hawaiian", "cajun", "southern", "latin_american", "tex-mex", "asian", "african", "polish", "russian", "brazilian",
  "colombian", "venezuelan", "puerto_rican", "jamaican", "nepalese", "pakistani", "afghan", "persian", "moroccan", "honduran", "guatemalan",
  "dominican", "korean_bbq", "szechuan", "cantonese", "sichuan", "taiwanese", "malaysian", "indonesian", "burmese", "bangladeshi", "somali",
  "nigerian", "ghanaian", "egyptian", "israeli", "armenian", "georgian", "ukrainian", "portuguese", "argentinian", "chilean", "ecuadorian"]);
const foodNouns: Record<string, string> = {
  pizza: "pizza place", coffee_shop: "coffee shop", coffee: "coffee shop", donut: "donut shop", burger: "burger place", sandwich: "sandwich shop",
  ice_cream: "ice cream shop", bagel: "bagel shop", chicken: "chicken restaurant", seafood: "seafood restaurant", steak_house: "steakhouse",
  bbq: "barbecue restaurant", barbecue: "barbecue restaurant", sushi: "sushi restaurant", tacos: "taco shop", taco: "taco shop",
  breakfast: "breakfast spot", diner: "diner", tea: "tea shop", bubble_tea: "bubble tea shop", juice: "juice bar", noodle: "noodle restaurant",
  ramen: "ramen restaurant", dessert: "dessert shop", wings: "wings restaurant", kebab: "kebab shop", fish_and_chips: "fish and chips shop",
  vegetarian: "vegetarian restaurant", vegan: "vegan restaurant", soul_food: "soul food restaurant", hot_dog: "hot dog shop", crepe: "crepe shop",
  pho: "pho restaurant", dumplings: "dumpling restaurant", bakery: "bakery", cake: "bakery", pastry: "pastry shop", smoothie: "smoothie bar",
};
const tradeNouns: Record<string, string> = {
  nails: "nail salon", lashes: "lash studio", waxing: "waxing studio", skin_care: "skin care studio", tanning: "tanning salon", brows: "brow studio",
  tyres: "tire shop", car_parts: "auto parts store", tattoo: "tattoo studio", massage: "massage studio", bridal: "bridal shop", boutique: "boutique",
  shoes: "shoe store", jewelry: "jewelry store", furniture: "furniture store", pet: "pet store", pet_grooming: "pet grooming salon",
  dry_cleaning: "dry cleaner", tailor: "tailor shop", optician: "optician", gift: "gift shop", alcohol: "liquor store", bicycle: "bike shop",
  electrician: "electrical business", plumber: "plumbing business", carpenter: "carpentry business", painter: "painting business",
  hvac: "heating and cooling business", roofer: "roofing business", photographer: "photography business", locksmith: "locksmith business",
};
const words = (code: string) => {
  let text = code.toLowerCase().replace(/_/g, " ");
  // Cuisines of more than one word first ("middle eastern" -> "Middle Eastern"), then single words ("mexican" -> "Mexican").
  for (const name of nationalities) if (name.includes("_") && text.includes(name.replace(/_/g, " "))) text = text.replace(name.replace(/_/g, " "), titled(name));
  return text.replace(/\b([a-z])([a-z-]*)/g, (whole, first: string, rest: string) => nationalities.has(whole) ? (whole === "tex-mex" ? "Tex-Mex" : first.toUpperCase() + rest) : whole);
};
const titled = (code: string) => code.split("_").map((part) => part[0].toUpperCase() + part.slice(1)).join(" ").replace(/^Tex-mex$/i, "Tex-Mex");
const family = (text: string) =>
  /restaurant|food|cafe|coffee|bakery|\bpub\b|\bbar\b|pizza|diner|grill|deli|bistro|eatery|taco|burger|sandwich|ice cream|dessert|juice|tea\b|donut|bagel|steakhouse|sushi|kitchen|place|spot|shop$/i.test(text)
    && !/tire|auto|car |nail|tattoo|bridal|shoe|jewel|pet|liquor|bike|gift|furniture|flower|tailor/i.test(text) ? "food"
  : /\bcar\b|auto|tire|tyre|vehicle|motor|mechanic|body shop|oil change|transmission|smog|windshield|brake/i.test(text) ? "car"
  : /hair|barber|beauty|salon|nail|\bspa\b|lash|brow|tann|massage|cosmetic|wax|skin/i.test(text) ? "beauty" : "other";
const generic = new Set(["restaurant", "cafe", "bar", "pub", "store", "shop", "salon", "business", "car repair shop", "hair salon", "beauty salon"]);

function cuisineNoun(cuisine: string, category: string) {
  if (foodNouns[cuisine]) return foodNouns[cuisine];
  if (nationalities.has(cuisine)) return `${titled(cuisine)} ${/cafe/.test(category) ? "cafe" : "restaurant"}`;
  return null;
}

// The most precise kind of business the map supports, checked against the business's own name: Overture's category
// ("Mexican restaurant"), else the OpenStreetMap cuisine ("pizza place") or trade ("tire shop"), else the broad category.
export function specificNoun(facts: Pick<DraftFacts, "name" | "category" | "details">) {
  const base = businessNoun(facts.name, facts.category);
  const details = facts.details ?? {};
  const categoryFamily = family((facts.category ?? "").replace(/_/g, " "));
  const candidates = [
    details.overture_category ? words(details.overture_category) : null,
    ...(details.cuisine ?? []).map((cuisine) => cuisineNoun(cuisine, facts.category ?? "")),
    details.beauty ? tradeNouns[details.beauty] : null, details.shop ? tradeNouns[details.shop] : null, details.craft ? tradeNouns[details.craft] : null,
  ];
  for (const found of candidates) {
    // A cafe that Overture files under "...restaurant" is still a cafe: "Middle Eastern cafe".
    const candidate = found && /cafe|coffee/.test(facts.category ?? "") ? found.replace(/restaurant$/, "cafe") : found;
    if (!candidate || generic.has(candidate.toLowerCase())) continue;
    if (base !== "business" && family(candidate) !== categoryFamily) continue;  // another kind of business than the category says
    if (!categoryFor(facts.name, candidate)) continue;  // the business's name says otherwise
    return candidate;
  }
  return base;
}

const list = (items: string[]) => items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
// One sentence on what a website could show, from what the map records (nothing is guessed). Only for businesses
// without a website of their own.
export function detailFor(facts: Pick<DraftFacts, "name" | "category" | "verdict" | "details">) {
  if (!["no_website_found", "third_party_only"].includes(facts.verdict)) return "";
  const details = facts.details ?? {};
  const kind = family(specificNoun(facts) + " " + (facts.category ?? "").replace(/_/g, " "));
  if (kind === "food") {
    const items = ["your menu", ...(details.takeaway ? ["takeaway options"] : []), ...(details.delivery ? ["delivery options"] : []),
      ...(details.outdoor_seating ? ["outdoor seating"] : []), ...(details.drive_through ? ["drive-through"] : []),
      ...(details.hours ? ["opening hours"] : [])];
    return `A simple website could put ${list(items)} in front of people searching nearby on their phones.`;
  }
  const services = list(["your services", ...(details.hours ? ["opening hours"] : [])]);
  if (kind === "car") return `A simple website could show ${services} to drivers looking for help nearby.`;
  if (kind === "beauty") return `A simple website could show ${services} and make it easy for new clients to find you.`;
  return details.hours ? `A simple website could show ${services} to customers searching nearby.` : "";
}

// Map details as short labels for the lead page ("Mexican cuisine · takeaway · lists opening hours").
export function detailLabels(details: BusinessDetails | null | undefined) {
  if (!details) return [];
  return [
    ...(details.overture_category ? [words(details.overture_category)] : []),
    ...(details.cuisine ?? []).map((cuisine) => words(cuisine) + " cuisine"),
    ...[details.shop, details.craft, details.beauty].filter((value): value is string => Boolean(value)).map((value) => tradeNouns[value] ?? words(value)),
    ...(details.takeaway ? ["takeaway"] : []), ...(details.delivery ? ["delivery"] : []), ...(details.outdoor_seating ? ["outdoor seating"] : []),
    ...(details.drive_through ? ["drive-through"] : []), ...(details.hours ? ["lists opening hours"] : []),
  ];
}

// A check date is named only while it is recent; an older one reads "recently".
const checkedWhen = (checkedAt: string | null, now = Date.now()) =>
  checkedAt && now - new Date(checkedAt).getTime() < 10 * 86_400_000 ? "on " + friendlyDay(checkedAt) : "recently";

// The one thing noticed about the business, as a correct, natural sentence. The template uses it as it is; the AI
// rewords it in its own words but may add nothing to it.
// "Town of Monico" (as map data names some places) reads "Monico" in an email.
export const placeName = (city: string) => (city ?? "").replace(/^(town|city|village|township|borough) of\s+/i, "").trim();

export function observationFor(input: DraftFacts, now = Date.now(), withAddress = true) {
  const facts = { ...input, city: placeName(input.city) };
  const noun = specificNoun(facts);
  const listed = withAddress ? host(facts.listedWebsite) : "";
  const page = platformName(facts.website || facts.listedWebsite);
  const when = checkedWhen(facts.checkedAt, now);
  switch (facts.verdict) {
    case "no_website_found": return `I was looking for ${facts.name} online and couldn't find a website for your ${noun} in ${facts.city}.`;
    case "third_party_only": return page
      ? `I came across ${facts.name} in ${facts.city}, but the only page I could find for you was on ${page} rather than your own website.`
      : `I came across ${facts.name} in ${facts.city}, but I couldn't find a website of your own.`;
    case "unreachable": return `When I tried to visit ${listed || "your website"} ${when}, it didn't load.`;
    case "parked": return `When I checked ${listed || "your web address"} ${when}, it showed a parked or for-sale page rather than your website.`;
    default: return `I came across ${facts.name} in ${facts.city} while looking at local ${noun === "business" ? "businesses" : noun + "s"}.`;
  }
}

// Upgrade leads have a website: the email names what could be better and never says it couldn't be found.
function upgradeDraft(facts: DraftFacts) {
  const site = host(facts.website) || "your website";
  const points = (facts.improvements ?? []).slice(0, 2).map((item) => "- " + item.replace(/\.$/, "")).join("\n");
  return {
    subject: `A few ideas for ${facts.name}'s website`.slice(0, 200),
    body: [`Hi ${facts.name} team,`, `I came across your site (${site}) and had a couple of ideas that could help customers in ${facts.city}:`, points,
      "I build simple, affordable websites for local businesses and could put together a free preview of an upgraded version for you to look at.",
      "Would that be useful?",
      `Thanks,\n${facts.senderName || "[Your name]"}${facts.senderBusiness ? "\n" + facts.senderBusiness : ""}`].join("\n\n"),
  };
}

export function templateDraft(facts: DraftFacts) {
  if (facts.verdict === "upgrade") return upgradeDraft(facts);
  const observation = [observationFor(facts), detailFor(facts)].filter(Boolean).join(" ");
  const offer = facts.offer || "I build simple, affordable websites for small local businesses — mobile-friendly, quick to launch, and easy for customers to find.";
  return {
    subject: `A website for ${facts.name}`.slice(0, 200),
    body: [`Hi ${facts.name} team,`, observation, offer,
      "Would you be open to a quick chat, or should I send over a couple of examples?",
      `Thanks,\n${facts.senderName || "[Your name]"}${facts.senderBusiness ? "\n" + facts.senderBusiness : ""}`].join("\n\n"),
  };
}

const draftSchema = z.object({ subject: z.string().min(3).max(120), body: z.string().min(40).max(2000) });

const systemPrompt = "You write short, honest, one-to-one cold emails offering website design to small local businesses. " +
  "Use only the facts provided. Never invent reviews, statistics, prices, deadlines, mutual connections or claims about the business. " +
  "Never guess what the business sells, how it looks, its history or its customers. " +
  "\"observation\" is the one thing you noticed about the business: say it in the first person in your own natural words, keeping " +
  "every fact in it (the business type, the platform, the date) and adding nothing; mention no other place, platform or website. " +
  "\"detail\", when given, is a second sentence on what a website could show for them: reword it the same way, keeping every " +
  "item in it and adding none (no other dishes, services, features or opening times). " +
  "Never write a web address, link or URL (no http, no www, no domain names). " +
  "Never say \"today\", \"right now\" or \"at the moment\" about the website: it was checked earlier. " +
  "The \"offer\" is the sender's own text: keep its meaning and any price exactly as written. " +
  "Plain text, under 120 words, friendly and specific, one clear question at the end, no links, no emojis. " +
  "Lay the body out like a professional email, with a blank line (\\n\\n) between parts: the greeting on its own line " +
  "(\"Hi <business> team,\"; the app may swap it for another greeting); a short paragraph on what you noticed about the business; a short paragraph with the offer; the closing " +
  "question on its own; then \"Best regards,\" with the sender name and business each on their own line below it. Never one long paragraph. " +
  "Do not add an unsubscribe line or postal address; those are appended automatically. " +
  "When \"improvements\" is not empty, the business already has a basic website: never say you couldn't find a website; mention one or two " +
  "of the listed improvements (and nothing else about their site) and offer a free preview of an upgraded version. " +
  'Reply with only a JSON object: {"subject": "...", "body": "..."}';

// Lays out any email body like a professional email, whoever wrote it (AI, template or you): greeting on its own
// line, short paragraphs of one or two sentences, the closing question on its own, then "Best regards," and the
// signature lines. Text is never changed, only spacing. Bodies that are already laid out stay as they are.
const closings = /^(best regards|kind regards|warm regards|regards|best|thanks|thank you|many thanks|cheers|sincerely|all the best)[,!.]?$/i;
const greetingPattern = /^((?:hi|hello|hey|dear|good (?:morning|afternoon|evening|day))\b[^\n.!?]{0,80}?[,!])\s+(?=\S)/i;
export function formatEmailBody(body: string) {
  const text = body.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return text;
  // The signature: short final lines (a name, a business), with or without a closing word above them.
  const lines = text.split("\n");
  const signature: string[] = [];
  while (lines.length > 1) {
    const last = lines[lines.length - 1].trim();
    if (last === "" ) { lines.pop(); continue; }
    if (signature.length < 4 && last.length <= 60 && !/[.?!:;]$/.test(last) && !closings.test(last) && last.split(/\s+/).length <= 7) {
      signature.unshift(last); lines.pop(); continue;
    }
    break;
  }
  let closing = "";
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length && closings.test(lines[lines.length - 1].trim())) closing = lines.pop()!.trim();
  if (!signature.length) { lines.push(...(closing ? [closing] : [])); closing = ""; }
  // The main text: greeting first, then paragraphs of at most two sentences; a closing question stands alone.
  let main = lines.join("\n").trim();
  let greeting = "";
  const greet = greetingPattern.exec(main);
  if (greet) { greeting = greet[1].trim(); main = main.slice(greet[0].length).trim(); }
  const paragraphs: string[] = [];
  for (const block of main.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean)) {
    const sentences = block.replace(/\s*\n\s*/g, " ").split(/(?<=[.!?])\s+(?=["“(]?[A-Z0-9$])/);
    if (sentences.length <= 2 && !(sentences.length === 2 && sentences[1].trim().endsWith("?"))) { paragraphs.push(block); continue; }
    let current: string[] = [];
    for (const sentence of sentences) {
      if (sentence.trim().endsWith("?") && current.length) { paragraphs.push(current.join(" ")); current = []; }
      current.push(sentence.trim());
      if (current.length === 2 && !sentence.trim().endsWith("?")) { paragraphs.push(current.join(" ")); current = []; }
    }
    if (current.length) paragraphs.push(current.join(" "));
  }
  const end = signature.length ? [(closing || "Best regards,").replace(/[.!,]?$/, ",") + "\n" + signature.join("\n")] : [];
  return [greeting, ...paragraphs, ...end].filter(Boolean).join("\n\n");
}

function parseDraft(text: string) {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    const parsed = draftSchema.safeParse(JSON.parse(match[0]));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type Provider = { name: string; configured: () => boolean; run: (prompt: string, request: typeof fetch) => Promise<string> };

// Free providers only: Google Gemini (AI Studio free tier), then OpenRouter's free model router.
// Any failure moves on to the next provider, and finally to the built-in template.
export const aiProviders: Provider[] = [
  {
    name: "Gemini",
    configured: () => Boolean(process.env.GEMINI_API_KEY),
    run: async (prompt, request) => {
      const model = process.env.GEMINI_MODEL || "gemini-flash-lite-latest";
      const response = await request(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY! },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", maxOutputTokens: 2048 },
        }),
        signal: AbortSignal.timeout(30_000), redirect: "manual", cache: "no-store",
      });
      if (!response.ok) throw new Error("Gemini HTTP " + response.status);
      const json = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      return (json.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
    },
  },
  {
    name: "OpenRouter",
    configured: () => Boolean(process.env.OPENROUTER_API_KEY),
    run: async (prompt, request) => {
      const response = await request("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.OPENROUTER_API_KEY, "X-Title": "LeadHunter AI" },
        body: JSON.stringify({ model: process.env.OPENROUTER_MODEL || "openrouter/free", max_tokens: 2048,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: prompt }] }),
        signal: AbortSignal.timeout(45_000), redirect: "manual", cache: "no-store",
      });
      if (!response.ok) throw new Error("OpenRouter HTTP " + response.status);
      const json = await response.json() as { choices?: { message?: { content?: string } }[] };
      return json.choices?.[0]?.message?.content ?? "";
    },
  },
];

// Optional AI drafting. Models only see verified facts and must not invent claims;
// if every configured provider fails, the template is used.
const missingWebsiteClaim = /couldn'?t find|could not find|can'?t find|no website|don'?t have a website|do not have a website|without a website|lack(s|ing)? a website/i;

// The facts as the AI sees them: one correct sentence about the business instead of the app's codes.
export function aiFacts(facts: DraftFacts) {
  return {
    business: facts.name, city: placeName(facts.city), observation: facts.verdict === "upgrade" ? "" : observationFor(facts, Date.now(), false),
    detail: facts.verdict === "upgrade" ? "" : detailFor(facts),
    improvements: facts.verdict === "upgrade" ? facts.improvements ?? [] : [],
    sender: facts.senderName, senderBusiness: facts.senderBusiness, offer: facts.offer,
  };
}

// An AI draft that breaks a rule is thrown away (the next provider, then the template, writes it instead).
const otherWebsiteWords = /\b(facebook|instagram|yelp|tiktok|linktree|tripadvisor|nextdoor|linkedin|youtube|google business)\b/i;
export function draftProblem(draft: { subject: string; body: string }, facts: DraftFacts): string | null {
  const text = draft.subject + "\n" + draft.body;
  // Your own offer or business name may carry your web address; any other address is not allowed.
  const yours = (facts.offer + " " + facts.senderBusiness).toLowerCase();
  const addresses = text.match(/https?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]+\.(?:com|net|org|site|io|co|us|biz|info|shop|store)\b/gi) ?? [];
  if (addresses.some((address) => !yours.includes(address.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "")))) return "contains a web address";
  if (/\[[^\]]*\]|\{[^}]*\}|<[^>]+>/.test(text)) return "contains a placeholder";
  if (/\b(right now|today|at the moment|this morning|this week)\b/i.test(draft.body) && ["unreachable", "parked"].includes(facts.verdict))
    return "says the website is down right now (it was checked earlier)";
  if (facts.verdict === "upgrade" && missingWebsiteClaim.test(text)) return "says an upgrade lead has no website";
  const named = otherWebsiteWords.exec(text)?.[1]?.toLowerCase().replace(" business", "");
  const page = platformName(facts.website || facts.listedWebsite).toLowerCase();
  if (named && !(facts.verdict === "third_party_only" && page.includes(named))) return `mentions ${named}, which the facts do not`;
  const kind = categoryFor(facts.name, facts.category);
  if (!kind && facts.category && new RegExp(`\\b${facts.category.replace(/_/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(draft.body)
    && !new RegExp(facts.category.replace(/_/g, " "), "i").test(facts.name)) return `calls it a ${facts.category.replace(/_/g, " ")}, which its name contradicts`;
  // Dishes, services and times the map does not record for this business.
  const allowed = [facts.name, observationFor(facts), detailFor(facts), facts.category, facts.offer, facts.senderBusiness].join(" ").toLowerCase()
    .replace(/_/g, " ");
  // ("polish" and "southern" are left out: nail polish, southern Oregon; "coffee" too: "a chat over coffee".)
  const food = [...nationalities].filter((code) => !["polish", "southern", "georgian"].includes(code)).map((code) => code.replace(/_/g, " "))
    .concat(["pizza", "sushi", "tacos?", "burgers?", "donuts?", "bagels?",
    "bbq", "barbecue", "seafood", "steaks?", "ramen", "noodles?", "kebabs?", "wings", "vegan", "vegetarian", "pho", "dumplings?", "smoothies?"]);
  for (const word of food) {
    const hit = new RegExp(`\\b${word}\\b`, "i").exec(draft.body);
    if (hit && !new RegExp(`\\b${word}\\b`, "i").test(allowed)) return `mentions ${hit[0].toLowerCase()}, which the map does not record`;
  }
  for (const [pattern, recorded] of [[/\b(takeaway|take-?out|to-go)\b/i, "takeaway"], [/\bdeliver(y|ies)\b/i, "delivery"],
    [/\b(outdoor seating|patio)\b/i, "outdoor seating"], [/\bdrive-?(through|thru)\b/i, "drive-through"]] as const) {
    const hit = pattern.exec(draft.body);
    if (hit && !allowed.includes(recorded)) return `mentions ${hit[0].toLowerCase()}, which the map does not record`;
  }
  if (/\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}:\d{2}\b/i.test(draft.body)) return "quotes opening times";
  if (draft.body.split(/\s+/).length > 170) return "too long";
  return null;
}

// Subjects and greetings rotate: the app (not the AI) picks one of these professional versions for every draft, so
// emails do not all start the same way. Regenerating always picks a different subject and greeting.
const newWebsiteSubjects = [
  (name: string) => `Website for ${name}`,
  (name: string) => `Quick question about ${name}`,
  (name: string) => `A simple website for ${name}`,
  (name: string) => `Helping ${name} get found online`,
  (name: string) => `An idea for ${name}`,
];
// Website-upgrade emails: the business has a site, so the subject is about improving it.
const upgradeSubjects = [
  (name: string) => `A few ideas for ${name}'s website`,
  (name: string) => `Quick idea for ${name}'s website`,
  (name: string) => `Improving ${name}'s website`,
  (name: string) => `An idea for ${name}`,
];
const greetings = [
  (name: string) => `Hi ${name} team,`,
  (name: string) => `Hello ${name} team,`,
  () => "Hello,",
  () => "Good day,",
  () => "Hi there,",
];
export const subjectOptions = (facts: Pick<DraftFacts, "name" | "verdict">) =>
  (facts.verdict === "upgrade" ? upgradeSubjects : newWebsiteSubjects).map((make) => make(facts.name).slice(0, 200));
export const greetingOptions = (name: string) => greetings.map((make) => make(name));
const leadingGreeting = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening|day))\b[^\n]{0,100}[,!]$/i;
export const greetingOf = (body: string) => { const first = body.trim().split("\n")[0]?.trim() ?? ""; return leadingGreeting.test(first) ? first : ""; };

// One of the options, never the one used before (when regenerating).
function pick(options: string[], previous: string | undefined, random: () => number) {
  const fresh = options.filter((option) => option.toLowerCase() !== previous?.trim().toLowerCase());
  const pool = fresh.length ? fresh : options;
  return pool[Math.floor(random() * pool.length) % pool.length];
}

// Puts the chosen subject and greeting on a draft, replacing whatever greeting the writer (AI or template) used.
export function withOpening(draft: { subject: string; body: string }, facts: Pick<DraftFacts, "name" | "verdict">,
  previous?: { subject: string; body: string }, random: () => number = Math.random) {
  const subject = pick(subjectOptions(facts), previous?.subject, random);
  const greeting = pick(greetingOptions(facts.name), previous ? greetingOf(previous.body) : undefined, random);
  const parts = draft.body.trim().split(/\n{2,}/);
  if (parts.length && leadingGreeting.test(parts[0].trim())) parts.shift();
  else if (parts.length) {
    // A greeting run into the first sentence ("Hi team, I noticed..."): drop just the greeting.
    const inline = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening|day))\b[^\n.!?]{0,80}?[,!]\s+(?=\S)/i.exec(parts[0]);
    if (inline) parts[0] = parts[0].slice(inline[0].length);
  }
  return { subject, body: [greeting, ...parts].join("\n\n") };
}

// previous: the draft being regenerated (its subject and greeting are not reused).
export async function generateDraft(facts: DraftFacts, request: typeof fetch = fetch, regenerate = false,
  previous?: { subject: string; body: string }, random: () => number = Math.random): Promise<{ subject: string; body: string; generatedBy: "template" | "ai" }> {
  const prompt = "Facts (JSON):\n" + JSON.stringify(aiFacts(facts)) + (regenerate ? "\nWrite a fresh take with a different opening and closing question." : "");
  for (const provider of aiProviders.filter((candidate) => candidate.configured())) {
    try {
      const draft = parseDraft(await provider.run(prompt, request));
      const problem = draft && draftProblem(draft, facts);
      if (problem) {
        console.error(JSON.stringify({ event: "ai_draft_rejected", provider: provider.name, reason: problem }));
        continue;
      }
      if (draft) { const opened = withOpening(draft, facts, previous, random); return { ...opened, body: formatEmailBody(opened.body), generatedBy: "ai" }; }
      console.error(JSON.stringify({ event: "ai_draft_invalid", provider: provider.name }));
    } catch (error) {
      console.error(JSON.stringify({ event: "ai_draft_failed", provider: provider.name, message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
    }
  }
  const template = withOpening(templateDraft(facts), facts, previous, random);
  return { ...template, body: formatEmailBody(template.body), generatedBy: "template" };
}

// The closing line of every email. New-website emails always end with an apology in case the research missed
// their website, plus the way to opt out; the wording rotates between versions that mean the same thing. The app adds
// it at send time (never the AI), so it is always there and cannot be edited away. Website-upgrade emails, which know
// the business has a site, keep the plain opt-out line.
export const missedWebsiteLines = [
  `If you already have a website I missed, please accept my apologies. Simply reply "Unsubscribe" and I won't contact you again.`,
  `I may have missed your website in my research. If so, I'm sorry for the interruption. Reply "Unsubscribe" and you won't hear from me again.`,
  `If you already have a website that I missed, my apologies. Just reply "Unsubscribe" and I won't contact you again.`,
  `It's possible I missed your website while researching. If so, I'm sorry for the interruption. Reply "Unsubscribe" and you won't hear from me again.`,
] as const;
export const plainOptOutLine = `Not interested? Reply "Unsubscribe" and I won't email you again.`;

// Same message, same line (so what you preview is what is sent); different messages rotate.
export function closingLine(verdict: string, seed: string) {
  if (verdict === "upgrade") return plainOptOutLine;
  let hash = 0;
  for (const character of seed) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return missedWebsiteLines[hash % missedWebsiteLines.length];
}

// What US law (CAN-SPAM) requires in any email that offers a paid service, even from an individual: a valid postal
// address and a working way to opt out. The opt-out is a reply to your own Gmail (no link to the app); the app
// watches for it and stops all email to that address.
export function complianceFooter(sender: { senderName: string; businessName: string; postalAddress: string }, line: string = plainOptOutLine) {
  return `\n\n--\n${sender.senderName}${sender.businessName ? ", " + sender.businessName : ""}\n${sender.postalAddress}\n${line}`;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// HTML version of the email: the same text, with a clickable Unsubscribe link at the bottom that opens an email to
// your own address with the subject "Unsubscribe" (no link to the app).
export function htmlEmail(body: string, sender: { senderName: string; businessName: string; postalAddress: string; email: string }, line: string = plainOptOutLine) {
  const paragraphs = escapeHtml(body.trim()).split(/\n{2,}/).map((part) => `<p>${part.replace(/\n/g, "<br>")}</p>`).join("\n");
  const unsubscribe = `mailto:${encodeURIComponent(sender.email).replace(/%40/g, "@")}?subject=Unsubscribe`;
  return `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">\n${paragraphs}\n` +
    `<p>${escapeHtml(line)}</p>\n` +
    `<p style="margin-top:24px;font-size:12px;color:#777">${escapeHtml(sender.senderName)}${sender.businessName ? ", " + escapeHtml(sender.businessName) : ""}<br>` +
    `${escapeHtml(sender.postalAddress)}<br><a href="${unsubscribe}" style="color:#777">Unsubscribe</a></p>\n</body></html>`;
}
