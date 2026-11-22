import type { requireAdmin } from "./auth";

type Db = Awaited<ReturnType<typeof requireAdmin>>;

// Today's sending allowance, counted exactly as the database counts it when sending: emails sent in the last 24 hours
// (or since you restarted the count, if that is more recent). Both My leads and Emails show this same figure.
export async function sendingQuota(db: Db) {
  const { data: settings } = await db.from("owner_settings").select("daily_limit,count_sends_from").maybeSingle();
  const limit = settings?.daily_limit ?? 50;
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const since = settings?.count_sends_from && settings.count_sends_from > dayAgo ? settings.count_sends_from : dayAgo;
  const { count } = await db.from("messages").select("id", { count: "exact", head: true }).in("status", ["sending", "sent"]).gt("sent_at", since);
  const sent = count ?? 0;
  return { sent, limit, left: Math.max(0, limit - sent) };
}

export const quotaText = (quota: { sent: number; limit: number; left: number }) =>
  `${quota.sent} of ${quota.limit} sent today · ${quota.left} left`;
