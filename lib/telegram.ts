// Telegram notifications through a bot you create with @BotFather. Failures never block the workflow.
const token = () => (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
const chat = () => (process.env.TELEGRAM_CHAT_ID ?? "").trim();

export function telegramConfigured() {
  return Boolean(token() && chat());
}

export type TelegramResult = { ok: true } | { ok: false; reason: string };

export async function sendTelegram(text: string, request: typeof fetch = fetch): Promise<TelegramResult> {
  if (!token() || !chat()) return { ok: false, reason: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set." };
  if (!/^\d+:[\w-]{20,}$/.test(token())) {
    return { ok: false, reason: "TELEGRAM_BOT_TOKEN does not look like a BotFather token (digits, a colon, then letters). Re-copy it from @BotFather." };
  }
  if (!/^-?\d+$/.test(chat())) {
    return { ok: false, reason: "TELEGRAM_CHAT_ID must be only digits (for example 123456789), without quotes or spaces." };
  }
  try {
    const response = await request(`https://api.telegram.org/bot${token()}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat(), text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000), redirect: "manual", cache: "no-store",
    });
    if (response.ok) return { ok: true };
    const json = await response.json().catch(() => ({})) as { description?: string };
    const description = (json.description ?? "HTTP " + response.status).slice(0, 200);
    console.error(JSON.stringify({ event: "telegram_failed", status: response.status, description }));
    const hint = /chat not found/i.test(description) ? " Open your bot in Telegram, press Start, and check TELEGRAM_CHAT_ID." :
      /unauthorized/i.test(description) ? " The bot token is wrong or was revoked; copy it again from @BotFather." :
      /blocked by the user/i.test(description) ? " You blocked the bot; unblock it in Telegram and press Start." : "";
    return { ok: false, reason: "Telegram replied: " + description + "." + hint };
  } catch (error) {
    return { ok: false, reason: "Could not reach Telegram: " + (error instanceof Error ? error.message : "unknown error").slice(0, 150) };
  }
}

export async function notify(text: string, request: typeof fetch = fetch): Promise<boolean> {
  return (await sendTelegram(text, request)).ok;
}
