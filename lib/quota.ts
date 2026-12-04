import type { requireAdmin } from "./auth";

type Db = Awaited<ReturnType<typeof requireAdmin>>;

// The daily sending limit: 50 unless you set your own, from 1 to 500 (Gmail's own cap for a normal account is about
// 500 recipients a day). The database enforces the same range.
export const defaultDailyLimit = 50;
export const maxDailyLimit = 500;

// Today's sending allowance, counted by the database exactly as it counts when sending (emails sent in the last 24
// hours, or since you restarted the count; an email still being sent counts from when it was claimed), plus the slots
// kept for approved follow-ups due within 24 hours. Both My leads and Emails show this same figure.
export async function sendingQuota(db: Db) {
  const { data: settings } = await db.from("owner_settings").select("owner_id,daily_limit").maybeSingle();
  const limit = settings?.daily_limit ?? defaultDailyLimit;
  if (!settings?.owner_id) return { sent: 0, limit, left: limit, kept: 0 };
  const [{ data: counted }, { data: reserved }] = await Promise.all([
    db.rpc("sends_counted", { target_owner: settings.owner_id }),
    db.rpc("followup_slots_kept", { target_owner: settings.owner_id }),
  ]);
  const sent = Number(counted ?? 0);
  const kept = Number(reserved ?? 0);
  return { sent, limit, kept, left: Math.max(0, limit - sent - kept) };
}

export const quotaText = (quota: { sent: number; limit: number; left: number; kept?: number }) =>
  `${quota.sent} of ${quota.limit} sent today` + (quota.kept ? ` · ${quota.kept} kept for follow-ups due today` : "") + ` · ${quota.left} left`;

// While sending, the inbox is checked for "Unsubscribe" replies at most every 10 minutes: due when it was never
// checked, when the last check is 10 minutes old, or when the stored time is unreadable or in the future.
export const unsubscribeCheckMinutes = 10;
export function unsubscribeCheckDue(lastChecked: string | null | undefined, now = Date.now()) {
  const last = lastChecked ? Date.parse(lastChecked) : NaN;
  if (!Number.isFinite(last) || last > now) return true;
  return now - last >= unsubscribeCheckMinutes * 60_000;
}
