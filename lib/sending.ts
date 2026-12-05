import { GmailError, appIdHeader, findSent, isDailyLimit, isRateLimit, sendEmail } from "./gmail";
import { closingLine, complianceFooter, formatEmailBody, htmlEmail } from "./outreach";

// Sending one approved first email, the same way from the Emails page (signed in) and from the scheduled job. The
// database steps differ only in how they identify you, so they are passed in.
type Failure = { message: string } | null;
export type SendSteps = {
  claim: (id: string) => PromiseLike<{ data: unknown; error: Failure }>;
  finish: (id: string, delivered: boolean, gmailMessage: string | null, gmailThread: string | null, failure: string | null) => PromiseLike<{ error: Failure }>;
  release: (id: string, failure: string) => PromiseLike<unknown>;
  cancel: (id: string, failure: string) => PromiseLike<unknown>;
};
export type Sender = { gmail_address: string; sender_name: string; business_name: string | null; postal_address: string };
type Claimed = { to_email: string; subject: string; body: string; label: string | null };

// sent; refused (taken out of the queue for good); daily (a daily limit: stop for today); wait (Gmail asked to slow
// down, or a fresh sign-in is needed: still queued); failed (Gmail refused this email); unknown (the result was not
// recorded: never resent, looked up in Gmail Sent later); blocked (the database could not claim it: still queued).
export type SendOutcome = { result: "sent" } | { result: "refused" | "daily" | "wait" | "login" | "failed" | "unknown" | "blocked"; reason: string };

// What a Gmail failure means for an email: wait (asked to slow down: nothing sent, back in the queue), daily (a daily
// limit), login (401/403: nothing sent, back in the queue), failed (Gmail refused this email: nothing sent, recorded),
// unknown (connection cut, timeout, 5xx: it may have gone; never resent, looked up in Sent later).
export function classifyFailure(failure: unknown): "wait" | "daily" | "login" | "failed" | "unknown" {
  if (isDailyLimit(failure)) return "daily";
  if (isRateLimit(failure)) return "wait";
  if (failure instanceof GmailError && (failure.status === 401 || failure.status === 403)) return "login";
  if (failure instanceof GmailError && failure.status >= 400 && failure.status < 500) return "failed";
  return "unknown";
}

// Refused for good: it can never be sent, so it leaves the queue instead of blocking the emails behind it.
export const refusedForGood = (reason: string) => /^Not sent:|Recipient is suppressed|excluded from outreach|Message is not approved|Message not found/.test(reason);
const cleanReason = (reason: string) => reason.replace(/^.*?(Not sent:|Daily sending limit)/, "$1");

export async function sendFirstEmail(steps: SendSteps, token: string, sender: Sender, id: string, websiteVerdict: string,
  send: typeof sendEmail = sendEmail): Promise<SendOutcome> {
  const { data, error } = await steps.claim(id);
  const claimed = (data as Claimed[] | null)?.[0];
  if (error || !claimed) {
    const reason = cleanReason(error?.message ?? "Could not claim the message");
    if (/daily sending limit/i.test(reason)) return { result: "daily", reason };
    if (refusedForGood(reason)) { await steps.cancel(id, reason.slice(0, 500)); return { result: "refused", reason }; }
    return { result: "blocked", reason };
  }
  const line = closingLine(websiteVerdict, id);
  const body = formatEmailBody(claimed.body);
  const details = { senderName: sender.sender_name, businessName: sender.business_name ?? "", postalAddress: sender.postal_address };
  let sent: Awaited<ReturnType<typeof sendEmail>>;
  try {
    sent = await send(token, {
      from: sender.gmail_address, fromName: sender.sender_name + (sender.business_name ? " — " + sender.business_name : ""),
      to: claimed.to_email, subject: claimed.subject, body: body + complianceFooter(details, line),
      html: htmlEmail(body, { ...details, email: sender.gmail_address }, line),
      // The app's label: lets it find this email in Sent if its result is not recorded, instead of ever sending it twice.
      headers: claimed.label ? { [appIdHeader]: claimed.label } : undefined,
    });
  } catch (failure) {
    const reason = (failure instanceof Error ? failure.message : "Delivery failed").slice(0, 500);
    // Gmail asked to slow down or its daily limit is reached: nothing was sent; back in the queue.
    if (isRateLimit(failure) || isDailyLimit(failure)) {
      await steps.release(id, reason);
      return { result: isDailyLimit(failure) ? "daily" : "wait", reason };
    }
    // The access pass was withdrawn (401) or the login lacks permission (403): nothing was sent; back in the queue.
    if (failure instanceof GmailError && (failure.status === 401 || failure.status === 403)) {
      await steps.release(id, reason);
      return { result: "login", reason };
    }
    // Gmail clearly refused this email (bad address...): nothing was sent; recorded as failed (Retry failed can resend).
    if (failure instanceof GmailError && failure.status >= 400 && failure.status < 500) {
      const { error: recordError } = await steps.finish(id, false, null, null, reason);
      return { result: "failed", reason: recordError ? reason + " (and its status could not be saved)" : reason };
    }
    // Connection cut, timeout, Gmail error 5xx: it may or may not have gone. It stays "sending" and is looked up in Gmail
    // Sent by its label on the next send or scheduled run; it is never sent twice.
    return { result: "unknown", reason };
  }
  const { error: recordError } = await steps.finish(id, true, sent.id, sent.threadId, null);
  if (recordError) return { result: "unknown", reason: "Gmail accepted the email but its sent status could not be saved; it is recorded from Gmail Sent shortly." };
  return { result: "sent" };
}

// First emails whose result was not recorded: found in Gmail Sent (recorded as sent) or not there (back in the queue).
export type Stuck = { message_id: string; to_email: string; label: string | null; claimed_at: string | null; approved_at: string | null };
export async function settleStuck(stuck: Stuck[], token: string, settle: (id: string, gmailMessage: string | null, gmailThread: string | null) => PromiseLike<unknown>,
  find: typeof findSent = findSent) {
  let settled = 0;
  for (const item of stuck) {
    // Labelled: looked up by its label from just before it was claimed. From before labels: any email to that address
    // since it was approved (the app never sends two emails to one address).
    const since = Date.parse(item.claimed_at ?? item.approved_at ?? "") || Date.now() - 30 * 86_400_000;
    try {
      const found = await find(token, item.to_email, since - 5 * 60_000, item.label && item.claimed_at ? item.label : null);
      await settle(item.message_id, found[0]?.id ?? null, found[0]?.threadId ?? null);
      settled++;
    } catch { /* Gmail could not be read: tried again next time (it stays "sending", never resent) */ }
  }
  return settled;
}
