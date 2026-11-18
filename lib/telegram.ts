// Telegram notifications through a bot you create with @BotFather. Failures never block the workflow.
export function telegramConfigured() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

export async function notify(text: string, request: typeof fetch = fetch): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat || !/^\d+:[\w-]+$/.test(token)) return false;
  try {
    const response = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000), redirect: "manual", cache: "no-store",
    });
    if (!response.ok) console.error(JSON.stringify({ event: "telegram_failed", status: response.status }));
    return response.ok;
  } catch {
    console.error(JSON.stringify({ event: "telegram_failed" }));
    return false;
  }
}
