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

export function aiConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export function integrationStatus() {
  return [
    { name: "Encryption secret (LEADHUNTER_SECRET)", ready: secretConfigured(), required: "Required for Gmail" },
    { name: "Gmail OAuth (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)", ready: gmailConfigured(), required: "Required to send email" },
    { name: "Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)", ready: telegramConfigured(), required: "Optional notifications" },
    { name: "Web search (BRAVE_SEARCH_API_KEY)", ready: searchConfigured(), required: "Optional: improves website discovery" },
    { name: "AI drafts (ANTHROPIC_API_KEY)", ready: aiConfigured(), required: "Optional: templates are used otherwise" },
  ];
}
