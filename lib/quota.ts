import type { requireAdmin } from "./auth";

type Db = Awaited<ReturnType<typeof requireAdmin>>;

// The daily sending limit: 50 unless you set your own, from 1 to 500 (Gmail's own cap for a normal account is about
// 500 recipients a day). The database enforces the same range.
export const defaultDailyLimit = 50;
export const maxDailyLimit = 500;

// Today's sending allowance, counted exactly as the database counts it when sending: emails sent in the last 24 hours
// (or since you restarted the count, if that is more recent). Both My leads and Emails show this same figure.
export async function sendingQuota(db: Db) {
  const { data: settings } = await db.from("owner_settings").select("daily_limit,count_sends_from").maybeSingle();
  const limit = settings?.daily_limit ?? defaultDailyLimit;
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const since = settings?.count_sends_from && settings.count_sends_from > dayAgo ? settings.count_sends_from : dayAgo;
  const { count } = await db.from("messages").select("id", { count: "exact", head: true }).in("status", ["sending", "sent"]).gt("sent_at", since);
  const sent = count ?? 0;
  return { sent, limit, left: Math.max(0, limit - sent) };
}

export const quotaText = (quota: { sent: number; limit: number; left: number }) =>
  `${quota.sent} of ${quota.limit} sent today · ${quota.left} left`;

// While sending, the inbox is checked for "Unsubscribe" replies at most every 10 minutes: due when it was never
// checked, when the last check is 10 minutes old, or when the stored time is unreadable or in the future.
export const unsubscribeCheckMinutes = 10;
export function unsubscribeCheckDue(lastChecked: string | null | undefined, now = Date.now()) {
  const last = lastChecked ? Date.parse(lastChecked) : NaN;
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= unsubscribeCheckMinutes * 60_000;
}
