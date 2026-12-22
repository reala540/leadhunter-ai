// Gmail OAuth and delivery through the Gmail REST API. gmail.send to send, gmail.readonly to notice replies,
// bounces and "Unsubscribe" requests (the app reads only headers and Gmail's short preview of each message).
// Connections made before readonly was added keep working with headers only (gmail.metadata).
export const gmailScopes = ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"];

export function gmailConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function authorizationUrl(redirectUri: string, state: string) {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? "", redirect_uri: redirectUri, response_type: "code",
    scope: gmailScopes.join(" "), access_type: "offline", prompt: "consent", include_granted_scopes: "false", state,
  });
}

async function tokenRequest(params: Record<string, string>, request: typeof fetch) {
  const response = await request("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID ?? "", client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "", ...params }),
    signal: AbortSignal.timeout(10_000), redirect: "manual", cache: "no-store",
  });
  const json = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; error?: string; expires_in?: number };
  if (!response.ok || !json.access_token) throw new GoogleTokenError(json.error ?? "http_" + response.status, response.status);
  return json;
}

// Why Google did not hand out an access pass. Only "invalid_grant" means the Gmail connection itself is no longer valid
// (revoked, expired, or the Google password changed): everything else is temporary or a setup problem.
export class GoogleTokenError extends Error {
  constructor(readonly code: string, readonly status: number) { super("Google token request failed: " + code); }
}
export function tokenProblem(error: unknown): { kind: "revoked" | "setup" | "temporary"; message: string } {
  if (error instanceof GoogleTokenError && error.code === "invalid_grant") {
    return { kind: "revoked", message: "Google says the Gmail connection is no longer valid (revoked or expired). Reconnect Gmail in Settings." };
  }
  if (error instanceof GoogleTokenError && ["invalid_client", "unauthorized_client"].includes(error.code)) {
    return { kind: "setup", message: `Google did not accept the app's sign-in settings (${error.code}). Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Cloudflare.` };
  }
  // The real reason, shortened (never a secret: token requests and decryption errors do not include one).
  const detail = error instanceof GoogleTokenError ? error.code
    : error instanceof Error ? `${error.name}: ${error.message}`.replace(/\s+/g, " ").slice(0, 140) : "unknown";
  return { kind: "temporary", message: `Google could not be reached just now (${detail}). Your Gmail connection is fine: try again in a minute.` };
}

export async function exchangeCode(code: string, redirectUri: string, request: typeof fetch = fetch) {
  const tokens = await tokenRequest({ code, redirect_uri: redirectUri, grant_type: "authorization_code" }, request);
  if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Remove the app's access in your Google account and reconnect.");
  const profile = await gmailApi("profile", tokens.access_token!, request) as { emailAddress?: string };
  if (!profile.emailAddress) throw new Error("Could not read the Gmail address.");
  return { refreshToken: tokens.refresh_token, email: profile.emailAddress.toLowerCase() };
}

export async function accessToken(refreshToken: string, request: typeof fetch = fetch) {
  return (await accessTokenWithExpiry(refreshToken, request)).token;
}

// An access pass and when it expires. A temporary failure (network, Google busy) is retried once after a short pause;
// a revoked connection or a setup problem is not.
export async function accessTokenWithExpiry(refreshToken: string, request: typeof fetch = fetch, pauseMs = 1500) {
  for (let attempt = 0; ; attempt++) {
    try {
      const json = await tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" }, request);
      return { token: json.access_token!, expiresAt: new Date(Date.now() + (json.expires_in ?? 3600) * 1000) };
    } catch (error) {
      if (attempt >= 1 || tokenProblem(error).kind !== "temporary") throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

async function gmailApi(path: string, token: string, request: typeof fetch, init?: RequestInit) {
  const response = await request("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    ...init, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15_000), redirect: "manual", cache: "no-store",
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = (json as { error?: { message?: string; errors?: { reason?: string }[]; status?: string } }).error;
    throw new GmailError(response.status, error?.errors?.[0]?.reason ?? error?.status ?? "", (error?.message ?? "").slice(0, 200));
  }
  return json;
}

// Gmail's own reason travels with the error, so the app can tell "sending too fast" from a real problem.
export class GmailError extends Error {
  constructor(readonly status: number, readonly reason: string, detail: string) {
    super(`Gmail API returned HTTP ${status}${reason ? " (" + reason + ")" : ""}${detail ? ": " + detail : ""}`);
  }
}
// Gmail asking to slow down (per-minute limit): wait and try again; nothing is wrong with the email.
export function isRateLimit(error: unknown) {
  if (!(error instanceof GmailError)) return false;
  return error.status === 429 || (error.status === 403 && /rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/i.test(error.reason)) ||
    /rate limit|too many|try again later/i.test(error.message);
}
// Gmail's own daily sending limit for the account (500 a day for a free Gmail account).
export function isDailyLimit(error: unknown) {
  return error instanceof GmailError && /dailyLimitExceeded|quotaExceeded|sending limit/i.test(error.reason + " " + error.message);
}

const headerValue = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
const encodeHeader = (value: string) => /^[\x20-\x7e]*$/.test(value) ? headerValue(value) :
  "=?UTF-8?B?" + Buffer.from(headerValue(value), "utf8").toString("base64") + "?=";

export interface OutgoingEmail { from: string; fromName: string; to: string; subject: string; body: string; html?: string;
  // Extra headers (for example the app's own X-LeadHunter-Id label, so it can find the email in Gmail later). Optional:
  // emails without them are built exactly as before.
  headers?: Record<string, string>;
  // Send as a reply in this Gmail conversation (follow-ups).
  threadId?: string }

const base64Lines = (text: string) => Buffer.from(text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
export function buildMime(email: OutgoingEmail) {
  const boundary = "lh_" + Buffer.from(email.to + email.subject).toString("hex").slice(0, 24);
  const content = email.html ? [
    `Content-Type: multipart/alternative; boundary="${boundary}"`, "", `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", base64Lines(email.body), `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", base64Lines(email.html), `--${boundary}--`,
  ] : ["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", base64Lines(email.body)];
  const lines = [
    `From: ${encodeHeader(email.fromName)} <${headerValue(email.from)}>`,
    `To: <${headerValue(email.to)}>`,
    `Subject: ${encodeHeader(email.subject)}`,
    "MIME-Version: 1.0",
    // Mail apps show an "Unsubscribe" button that emails you with this subject; the app watches for it.
    `List-Unsubscribe: <mailto:${headerValue(email.from)}?subject=unsubscribe>`,
    ...Object.entries(email.headers ?? {}).filter(([name]) => /^[A-Za-z][A-Za-z0-9-]{0,60}$/.test(name))
      .map(([name, value]) => `${name}: ${headerValue(value)}`),
    ...content,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

// Read-only lookups used to confirm what Gmail did with an email.
export async function messageHeaders(token: string, id: string, names: string[], request: typeof fetch = fetch) {
  const query = names.map((name) => "metadataHeaders=" + encodeURIComponent(name)).join("&");
  const message = await gmailApi("messages/" + encodeURIComponent(id) + "?format=metadata&" + query, token, request) as GmailMessage;
  return Object.fromEntries(names.map((name) => [name, header(message.payload?.headers, name.toLowerCase())]));
}
// The same headers for many emails in one batch request (emails Gmail cannot return are left out).
export async function messageHeadersMany(token: string, ids: string[], names: string[], request: typeof fetch = fetch) {
  const query = names.map((name) => "metadataHeaders=" + encodeURIComponent(name)).join("&");
  const result = new Map<string, Record<string, string>>();
  for (let index = 0; index < ids.length; index += 100) {
    const messages = await batchGet<GmailMessage>(token, ids.slice(index, index + 100).map((id) => "messages/" + encodeURIComponent(id) + "?format=metadata&" + query), request);
    for (const message of messages) {
      if (message.id) result.set(message.id, Object.fromEntries(names.map((name) => [name, header(message.payload?.headers, name.toLowerCase())])));
    }
  }
  return result;
}
// Finds emails in your Sent folder carrying the app's own label (an "X-LeadHunter-Id" header with a value only the app
// knows). Gmail replaces the Message-ID the app chooses but keeps this label, so it is how the app can tell, without
// resending, whether an email it could not record actually went out: it looks at what was sent to that address since
// just before the attempt and reads each one's label.
export const appIdHeader = "X-LeadHunter-Id";
export async function findSentWithId(token: string, to: string, sinceMs: number, appId: string, request: typeof fetch = fetch) {
  const query = `in:sent to:${to} after:${Math.floor(sinceMs / 1000) - 60}`;
  const found = await gmailApi("messages?maxResults=20&q=" + encodeURIComponent(query), token, request) as { messages?: { id: string }[] };
  const matches: string[] = [];
  for (const message of found.messages ?? []) {
    const headers = await messageHeaders(token, message.id, [appIdHeader], request);
    if (headers[appIdHeader] === appId) matches.push(message.id);
  }
  return matches;
}

// Emails in Sent to this address since a moment, with their conversation: those carrying the app's label `appId`, or
// with `appId` null any of them (for emails sent before first emails carried a label: the app never sends two
// emails to one address, so any email to it since it was approved is that one).
export async function findSent(token: string, to: string, sinceMs: number, appId: string | null, request: typeof fetch = fetch) {
  const query = `in:sent to:${to} after:${Math.floor(sinceMs / 1000) - 60}`;
  const found = await gmailApi("messages?maxResults=20&q=" + encodeURIComponent(query), token, request) as { messages?: { id: string; threadId?: string }[] };
  const matches: { id: string; threadId: string | null }[] = [];
  for (const message of found.messages ?? []) {
    if (appId !== null && (await messageHeaders(token, message.id, [appIdHeader], request))[appIdHeader] !== appId) continue;
    matches.push({ id: message.id, threadId: message.threadId ?? null });
  }
  return matches;
}

export async function sendEmail(token: string, email: OutgoingEmail, request: typeof fetch = fetch) {
  const sent = await gmailApi("messages/send", token, request, { method: "POST",
    body: JSON.stringify({ raw: buildMime(email), ...(email.threadId ? { threadId: email.threadId } : {}) }) }) as { id?: string; threadId?: string };
  if (!sent.id || !sent.threadId) throw new Error("Gmail did not confirm delivery");
  return { id: sent.id, threadId: sent.threadId };
}

// Opt-out requests: "Unsubscribe" (or stop / remove me / opt out) as the subject, or as the first words of a reply.
// The reply text is Gmail's short preview, cut before the quoted original so our own footer never counts.
export const unsubscribeSubject = /\b(unsubscribe|remove me|opt[ -]?out)\b|^\s*(re:\s*)?stop\s*$/i;
const unsubscribeText = /^\s*(please\s+)?(unsubscribe|stop|remove me|opt[ -]?out)\b/i;
type Header = { name: string; value: string };
const header = (headers: Header[] | undefined, name: string) => (headers ?? []).find((item) => item.name.toLowerCase() === name)?.value ?? "";
export const senderAddress = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
const ownWords = (snippet: string) => snippet.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
  .split(/\bOn\s.{0,120}?wrote:|-{2,}\s*Original Message|From:\s/i)[0];
export const asksToUnsubscribe = (subject: string, snippet = "") => unsubscribeSubject.test(subject) || unsubscribeText.test(ownWords(snippet));

interface GmailMessage { id?: string; threadId?: string; internalDate?: string; snippet?: string; payload?: { headers?: Header[] } }

// Up to 100 GET requests in one call (Cloudflare's free plan allows about 50 outbound requests per page).
async function batchGet<T>(token: string, paths: string[], request: typeof fetch): Promise<T[]> {
  if (!paths.length) return [];
  const boundary = "batch_leadhunter";
  const body = paths.map((path, index) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <m${index}>\r\n\r\n` +
    `GET /gmail/v1/users/me/${path}\r\n\r\n`).join("") + `--${boundary}--`;
  const response = await request("https://gmail.googleapis.com/batch/gmail/v1", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/mixed; boundary=" + boundary }, body,
    signal: AbortSignal.timeout(25_000), redirect: "manual", cache: "no-store",
  });
  if (!response.ok) throw new Error("Gmail batch request returned HTTP " + response.status);
  const results: T[] = [];
  for (const part of (await response.text()).split(/\r?\n--batch_/)) {
    const start = part.indexOf("{");
    const end = part.lastIndexOf("}");
    if (start < 0 || end < start || !/HTTP\/1\.1 200/.test(part)) continue;
    try { results.push(JSON.parse(part.slice(start, end + 1)) as T); } catch { /* not JSON */ }
  }
  return results;
}

// An automatic reply ("Out of office", "Thank you for your email, we will get back to you") is not a reply from the
// business: mail systems mark them with standard headers, and their subjects follow a few well-known patterns.
const autoSubject = /^(automatic reply|auto(matic)?[- ]?(reply|response|answer)|autoreply|out of (the )?office|away from (the )?office|on vacation|vacation reply|i am away|i'?m away|delivery status notification|undeliverable)/i;
// Acknowledgements ("Thank you for contacting us") are automatic only as a new subject, not in a "Re:" reply.
const acknowledgement = /^(thank you for (your|contacting)|thanks for (your|contacting)|we have received your|we received your)/i;
export function isAutoReply(headers: Header[] | undefined, subject: string) {
  const auto = header(headers, "auto-submitted").toLowerCase();
  if (auto && auto !== "no") return true;
  if (header(headers, "x-autoreply") || header(headers, "x-autorespond") || header(headers, "x-autoresponse")) return true;
  if (/auto_reply|auto-reply/i.test(header(headers, "precedence"))) return true;
  const bare = subject.replace(/^(re|fwd?|aw):\s*/i, "").trim();
  return autoSubject.test(bare) || (bare === subject.trim() && acknowledgement.test(bare));
}

export type ThreadState = "no_reply" | "replied" | "bounced" | "unsubscribed";
function stateOf(messages: GmailMessage[], ownAddress: string): ThreadState {
  const replies = messages.slice(1).map((message) => ({ from: header(message.payload?.headers, "from").toLowerCase(),
    subject: header(message.payload?.headers, "subject"), snippet: message.snippet ?? "", auto: isAutoReply(message.payload?.headers, header(message.payload?.headers, "subject")) }));
  if (replies.some((reply) => /mailer-daemon|postmaster/.test(reply.from))) return "bounced";
  const theirs = replies.filter((reply) => reply.from && !reply.from.includes(ownAddress.toLowerCase()) && !reply.auto);
  if (theirs.some((reply) => asksToUnsubscribe(reply.subject, reply.snippet))) return "unsubscribed";
  return theirs.length ? "replied" : "no_reply";
}
const replyHeaders = ["From", "Subject", "Auto-Submitted", "X-Autoreply", "X-Autorespond", "X-Autoresponse", "Precedence"]
  .map((name) => "&metadataHeaders=" + name).join("");
const threadPath = (threadId: string) => "threads/" + encodeURIComponent(threadId) + "?format=metadata" + replyHeaders;

// Everything that reached the inbox recently (not from you, not a bounce notice), so a reply is noticed within one run
// wherever it lands: in the email's own conversation or, when the business writes back separately (another subject,
// a phone app that breaks the conversation), as an email from the address you wrote to. Up to `pages` x 100 emails.
export type InboxMessage = { threadId: string; from: string; subject: string; snippet: string; auto: boolean };
export async function inboxMessages(token: string, sinceMs: number, ownAddress: string, pages = 3, request: typeof fetch = fetch): Promise<InboxMessage[]> {
  const found: InboxMessage[] = [];
  let pageToken = "";
  for (let page = 0; page < pages; page++) {
    const query = `in:inbox after:${Math.floor(sinceMs / 1000)} -from:me -from:(mailer-daemon OR postmaster)`;
    const list = await gmailApi("messages?" + new URLSearchParams({ q: query, maxResults: "100", ...(pageToken ? { pageToken } : {}) }), token, request) as
      { messages?: { id: string }[]; nextPageToken?: string };
    const ids = (list.messages ?? []).map((message) => message.id);
    if (!ids.length) break;
    const messages = await batchGet<GmailMessage>(token, ids.map((id) => `messages/${encodeURIComponent(id)}?format=metadata` + replyHeaders), request);
    for (const message of messages) {
      const from = senderAddress(header(message.payload?.headers, "from"));
      const subject = header(message.payload?.headers, "subject");
      if (!message.threadId || !from.includes("@") || from === ownAddress.toLowerCase()) continue;
      found.push({ threadId: message.threadId, from, subject, snippet: message.snippet ?? "", auto: isAutoReply(message.payload?.headers, subject) });
    }
    if (!list.nextPageToken) break;
    pageToken = list.nextPageToken;
  }
  return found;
}

export async function threadState(token: string, threadId: string, ownAddress: string, request: typeof fetch = fetch): Promise<ThreadState> {
  const thread = await gmailApi(threadPath(threadId), token, request) as { messages?: GmailMessage[] };
  return stateOf(thread.messages ?? [], ownAddress);
}

// Many conversations in one batch request; threads Gmail cannot return are left out.
export async function threadStates(token: string, threadIds: string[], ownAddress: string, request: typeof fetch = fetch) {
  const states = new Map<string, ThreadState>();
  for (let index = 0; index < threadIds.length; index += 100) {
    const threads = await batchGet<{ id?: string; messages?: GmailMessage[] }>(token, threadIds.slice(index, index + 100).map(threadPath), request);
    for (const thread of threads) if (thread.id) states.set(thread.id, stateOf(thread.messages ?? [], ownAddress));
  }
  return states;
}

// Senders of recent inbox emails asking to unsubscribe (subject, or first words of the message).
export async function inboxUnsubscribes(token: string, sinceMs: number, pages = 3, request: typeof fetch = fetch): Promise<string[]> {
  const found = new Set<string>();
  let pageToken = "";
  for (let page = 0; page < pages; page++) {
    // Gmail's own search narrows the inbox to emails containing an opt-out word (usually none or a handful), so the
    // app does not have to read every recent email before each send; each match is still checked word for word below.
    const query = `in:inbox after:${Math.floor(sinceMs / 1000)} {unsubscribe stop "remove me" "opt out" optout}`;
    const list = await gmailApi("messages?" + new URLSearchParams({ q: query, maxResults: "100", ...(pageToken ? { pageToken } : {}) }), token, request) as
      { messages?: { id: string }[]; nextPageToken?: string };
    const ids = (list.messages ?? []).map((message) => message.id);
    if (!ids.length) break;
    const messages = await batchGet<GmailMessage>(token, ids.map((id) => `messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`), request);
    let oldest = Infinity;
    for (const message of messages) {
      const date = Number(message.internalDate ?? 0);
      if (date) oldest = Math.min(oldest, date);
      if (date >= sinceMs && asksToUnsubscribe(header(message.payload?.headers, "subject"), message.snippet)) {
        const from = senderAddress(header(message.payload?.headers, "from"));
        if (from.includes("@")) found.add(from);
      }
    }
    if (oldest < sinceMs || !list.nextPageToken) break;
    pageToken = list.nextPageToken;
  }
  return [...found];
}

// Addresses that bounce notices in the inbox name ("Address not found", "Delivery incomplete", "Message not delivered"):
// the X-Failed-Recipients header, or the address in the notice's first words. Only addresses you emailed are acted on
// (the database checks), so an address quoted in some other notice changes nothing.
export async function inboxBounces(token: string, sinceMs: number, request: typeof fetch = fetch): Promise<string[]> {
  const query = `from:(mailer-daemon OR postmaster) after:${Math.floor(sinceMs / 1000)}`;
  const list = await gmailApi("messages?" + new URLSearchParams({ q: query, maxResults: "100" }), token, request) as { messages?: { id: string }[] };
  const ids = (list.messages ?? []).map((message) => message.id);
  if (!ids.length) return [];
  const notices = await batchGet<GmailMessage>(token, ids.map((id) => `messages/${encodeURIComponent(id)}?format=metadata` +
    "&metadataHeaders=X-Failed-Recipients&metadataHeaders=From"), request);
  const found = new Set<string>();
  for (const notice of notices) {
    if (!/mailer-daemon|postmaster/i.test(header(notice.payload?.headers, "from"))) continue;
    const listed = header(notice.payload?.headers, "x-failed-recipients") + " " + (notice.snippet ?? "");
    for (const address of listed.match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []) {
      const clean = address.toLowerCase();
      if (!/mailer-daemon|postmaster|googlemail\.com$/.test(clean)) found.add(clean);
    }
  }
  return [...found];
}
