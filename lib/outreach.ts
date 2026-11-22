import { z } from "zod";

export interface DraftFacts {
  name: string; city: string; category: string; verdict: string; website: string | null; listedWebsite: string | null;
  checkedAt: string | null; senderName: string; senderBusiness: string; offer: string;
  // Website-upgrade leads: the specific improvements found on their free-builder site.
  improvements?: string[];
}

const host = (url: string | null) => { try { return url ? new URL(url).hostname.replace(/^www\./, "") : ""; } catch { return ""; } };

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
  const day = facts.checkedAt ? new Date(facts.checkedAt).toISOString().slice(0, 10) : "recently";
  const listed = host(facts.listedWebsite);
  const observation = {
    no_website_found: `I was looking for ${facts.name} online and couldn't find a website for your ${facts.category} in ${facts.city}.`,
    third_party_only: `I came across ${facts.name} in ${facts.city}, but the only page I could find for you was on ${listed || "a social media platform"} rather than your own website.`,
    unreachable: `I tried to visit ${listed || "the website listed for " + facts.name} on ${day}, but it didn't load.`,
    parked: `I noticed that ${listed || "the website listed for " + facts.name} currently shows a parked or for-sale page.`,
  }[facts.verdict] ?? `I came across ${facts.name} in ${facts.city} while researching local ${facts.category} businesses.`;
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
  "Plain text, under 120 words, friendly and specific, one clear question at the end, no links, no emojis. " +
  "Lay the body out like a professional email, with a blank line (\\n\\n) between parts: the greeting on its own line " +
  "(\"Hi <business> team,\"; the app may swap it for another greeting); a short paragraph on what you noticed about the business; a short paragraph with the offer; the closing " +
  "question on its own; then \"Best regards,\" with the sender name and business each on their own line below it. Never one long paragraph. " +
  "Do not add an unsubscribe line or postal address; those are appended automatically. " +
  "If verdict is \"upgrade\", the business already has a basic website: never say you couldn't find a website; mention one or two of " +
  "the listed improvements (and nothing else about their site) and offer a free preview of an upgraded version. " +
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
  const prompt = "Facts (JSON):\n" + JSON.stringify(facts) + (regenerate ? "\nWrite a fresh take with a different opening and closing question." : "");
  for (const provider of aiProviders.filter((candidate) => candidate.configured())) {
    try {
      const draft = parseDraft(await provider.run(prompt, request));
      if (draft && facts.verdict === "upgrade" && missingWebsiteClaim.test(draft.subject + " " + draft.body)) {
        console.error(JSON.stringify({ event: "ai_draft_rejected", provider: provider.name, reason: "upgrade lead described as having no website" }));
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
