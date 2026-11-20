import { secretConfigured } from "./crypto";
import { gmailConfigured } from "./gmail";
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
    { name: "Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)", ready: telegramConfigured(), required: "Optional notifications" },
    { name: "On-demand Google check (Gemini grounding, GOOGLE_GROUNDING_ENABLED)", ready: groundingEnabled(), required: "Off until confirmed free for your model and project; use Search on Google meanwhile" },
    { name: "AI drafts — Gemini (GEMINI_API_KEY)", ready: Boolean(process.env.GEMINI_API_KEY), required: "Optional, free: tried first" },
    { name: "AI drafts — OpenRouter (OPENROUTER_API_KEY)", ready: Boolean(process.env.OPENROUTER_API_KEY), required: "Optional, free: tried second; the built-in template is used otherwise" },
  ];
}
