import { secretConfigured } from "./crypto";
import { gmailConfigured } from "./gmail";
import { searchConfigured } from "./search";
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
    { name: "Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)", ready: telegramConfigured(), required: "Optional notifications" },
    { name: "Google website check (uses GEMINI_API_KEY; OpenRouter double-checks)", ready: searchConfigured(), required: "Optional, free: searches Google for each lead you check or email" },
    { name: "AI drafts — Gemini (GEMINI_API_KEY)", ready: Boolean(process.env.GEMINI_API_KEY), required: "Optional, free: tried first" },
    { name: "AI drafts — OpenRouter (OPENROUTER_API_KEY)", ready: Boolean(process.env.OPENROUTER_API_KEY), required: "Optional, free: tried second; the built-in template is used otherwise" },
  ];
}
