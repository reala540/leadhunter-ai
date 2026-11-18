import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

export interface DraftFacts {
  name: string; city: string; category: string; verdict: string; website: string | null; listedWebsite: string | null;
  checkedAt: string | null; senderName: string; senderBusiness: string; offer: string;
}

const host = (url: string | null) => { try { return url ? new URL(url).hostname.replace(/^www\./, "") : ""; } catch { return ""; } };

export function templateDraft(facts: DraftFacts) {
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

// Optional AI drafting. The model only sees verified facts and must not invent claims;
// any error, refusal or invalid output falls back to the template.
export async function generateDraft(facts: DraftFacts): Promise<{ subject: string; body: string; generatedBy: "template" | "ai" }> {
  const fallback = { ...templateDraft(facts), generatedBy: "template" as const };
  if (!process.env.ANTHROPIC_API_KEY) return fallback;
  try {
    const client = new Anthropic({ timeout: 30_000, maxRetries: 1 });
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 2000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: {
        effort: "low",
        format: { type: "json_schema", schema: {
          type: "object", additionalProperties: false, required: ["subject", "body"],
          properties: { subject: { type: "string" }, body: { type: "string" } },
        } },
      },
      system: "You write short, honest, one-to-one cold emails offering website design to small local businesses. " +
        "Use only the facts provided. Never invent reviews, statistics, prices, deadlines, mutual connections or claims about the business. " +
        "Plain text, under 120 words, friendly and specific, one clear question at the end, no links, no emojis. " +
        "Do not add an unsubscribe line or postal address; those are appended automatically. Sign off with the sender name and business.",
      messages: [{ role: "user", content: "Facts (JSON):\n" + JSON.stringify(facts) }],
    });
    if (response.stop_reason === "refusal") return fallback;
    const text = response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
    const parsed = draftSchema.safeParse(JSON.parse(text));
    return parsed.success ? { ...parsed.data, generatedBy: "ai" } : fallback;
  } catch (error) {
    console.error(JSON.stringify({ event: "ai_draft_failed", type: error instanceof Error ? error.constructor.name : "unknown" }));
    return fallback;
  }
}

export function complianceFooter(sender: { senderName: string; businessName: string; postalAddress: string }, unsubscribeUrl: string) {
  return `\n\n--\n${sender.senderName}, ${sender.businessName}\n${sender.postalAddress}\n` +
    `You received this one-off email because your business contact details are publicly listed. ` +
    `To stop hearing from me, reply "unsubscribe" or visit: ${unsubscribeUrl}`;
}
