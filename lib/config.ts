import { secretConfigured } from "./crypto";
import { gmailConfigured } from "./gmail";
import { researchDispatchConfigured } from "./research";
import { groundingEnabled } from "./search";
import { telegramConfigured } from "./telegram";

export function appUrl() {
  const explicit = process.env.APP_URL?.replace(/\/+$/, "");
  if (explicit) return explicit;
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL;
  return vercel ? "https://" + vercel : "http://localhost:3000";
}


export function integrationStatus() {
  return [
    { name: "Encryption secret (LEADHUNTER_SECRET)", ready: secretConfigured(), required: "Required for Gmail" },
    { name: "Gmail OAuth (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)", ready: gmailConfigured(), required: "Required to send email" },
    { name: "Deep research start button (GITHUB_DISPATCH_TOKEN)", ready: researchDispatchConfigured(), required: "Required for the 🔎 Deep research buttons; the AI keys themselves are GitHub secrets (see Deep research below)" },
    { name: "Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)", ready: telegramConfigured(), required: "Optional notifications" },
    { name: "On-demand Google check (Gemini grounding, rotates across available models)", ready: groundingEnabled(), required: "Optional, free while your Gemini project has no billing; uses GEMINI_API_KEY" },
    { name: "AI drafts — Gemini (GEMINI_API_KEY)", ready: Boolean(process.env.GEMINI_API_KEY), required: "Optional, free: tried first" },
    { name: "AI drafts — OpenRouter (OPENROUTER_API_KEY)", ready: Boolean(process.env.OPENROUTER_API_KEY), required: "Optional, free: tried second; the built-in template is used otherwise" },
  ];
}
