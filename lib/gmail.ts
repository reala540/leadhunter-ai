// Gmail OAuth and delivery through the Gmail REST API. Only the gmail.send and gmail.metadata
// scopes are requested: the app can send mail and read message headers to detect replies,
// but it never reads message bodies.
export const gmailScopes = ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.metadata"];

export function gmailConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function authorizationUrl(redirectUri: string, state: string) {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? "", redirect_uri: redirectUri, response_type: "code",
    scope: gmailScopes.join(" "), access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
  });
}

async function tokenRequest(params: Record<string, string>, request: typeof fetch) {
  const response = await request("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID ?? "", client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "", ...params }),
    signal: AbortSignal.timeout(10_000), redirect: "manual", cache: "no-store",
  });
  const json = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; error?: string };
  if (!response.ok || !json.access_token) throw new Error("Google token request failed: " + (json.error ?? response.status));
  return json;
}

export async function exchangeCode(code: string, redirectUri: string, request: typeof fetch = fetch) {
  const tokens = await tokenRequest({ code, redirect_uri: redirectUri, grant_type: "authorization_code" }, request);
  if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Remove the app's access in your Google account and reconnect.");
  const profile = await gmailApi("profile", tokens.access_token!, request) as { emailAddress?: string };
  if (!profile.emailAddress) throw new Error("Could not read the Gmail address.");
  return { refreshToken: tokens.refresh_token, email: profile.emailAddress.toLowerCase() };
}

export async function accessToken(refreshToken: string, request: typeof fetch = fetch) {
  return (await tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" }, request)).access_token!;
}

async function gmailApi(path: string, token: string, request: typeof fetch, init?: RequestInit) {
  const response = await request("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    ...init, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15_000), redirect: "manual", cache: "no-store",
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Gmail API returned HTTP " + response.status);
  return json;
}

const headerValue = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
const encodeHeader = (value: string) => /^[\x20-\x7e]*$/.test(value) ? headerValue(value) :
  "=?UTF-8?B?" + Buffer.from(headerValue(value), "utf8").toString("base64") + "?=";

export interface OutgoingEmail { from: string; fromName: string; to: string; subject: string; body: string }

export function buildMime(email: OutgoingEmail) {
  const body = Buffer.from(email.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const lines = [
    `From: ${encodeHeader(email.fromName)} <${headerValue(email.from)}>`,
    `To: <${headerValue(email.to)}>`,
    `Subject: ${encodeHeader(email.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    // Mail apps show an "Unsubscribe" button that emails you with this subject; the app watches for it.
    `List-Unsubscribe: <mailto:${headerValue(email.from)}?subject=unsubscribe>`,
    "",
    body,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

export async function sendEmail(token: string, email: OutgoingEmail, request: typeof fetch = fetch) {
  const sent = await gmailApi("messages/send", token, request, { method: "POST", body: JSON.stringify({ raw: buildMime(email) }) }) as { id?: string; threadId?: string };
  if (!sent.id || !sent.threadId) throw new Error("Gmail did not confirm delivery");
  return { id: sent.id, threadId: sent.threadId };
}

// Opt-out requests are recognised from the subject line (the app can read headers only, not message text).
export const unsubscribeSubject = /\b(unsubscribe|remove me|opt[ -]?out)\b|^\s*(re:\s*)?stop\s*$/i;
type Header = { name: string; value: string };
const header = (headers: Header[] | undefined, name: string) => (headers ?? []).find((item) => item.name.toLowerCase() === name)?.value ?? "";
export const senderAddress = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

export type ThreadState = "no_reply" | "replied" | "bounced" | "unsubscribed";
export async function threadState(token: string, threadId: string, ownAddress: string, request: typeof fetch = fetch): Promise<ThreadState> {
  const thread = await gmailApi("threads/" + encodeURIComponent(threadId) + "?format=metadata&metadataHeaders=From&metadataHeaders=Subject", token, request) as {
    messages?: { payload?: { headers?: Header[] } }[];
  };
  const replies = (thread.messages ?? []).slice(1).map((message) => ({
    from: header(message.payload?.headers, "from").toLowerCase(), subject: header(message.payload?.headers, "subject") }));
  if (replies.some((reply) => /mailer-daemon|postmaster/.test(reply.from))) return "bounced";
  const theirs = replies.filter((reply) => reply.from && !reply.from.includes(ownAddress.toLowerCase()));
  if (theirs.some((reply) => unsubscribeSubject.test(reply.subject))) return "unsubscribed";
  return theirs.length ? "replied" : "no_reply";
}

// Senders of recent inbox emails whose subject asks to unsubscribe. Uses Gmail's batch endpoint so up to 100
// messages cost one request (Cloudflare's free plan allows about 50 outbound requests per page).
export async function inboxUnsubscribes(token: string, sinceMs: number, pages = 3, request: typeof fetch = fetch): Promise<string[]> {
  const found = new Set<string>();
  let pageToken = "";
  for (let page = 0; page < pages; page++) {
    const list = await gmailApi("messages?" + new URLSearchParams({ labelIds: "INBOX", maxResults: "100", ...(pageToken ? { pageToken } : {}) }), token, request) as
      { messages?: { id: string }[]; nextPageToken?: string };
    const ids = (list.messages ?? []).map((message) => message.id);
    if (!ids.length) break;
    const boundary = "batch_leadhunter";
    const body = ids.map((id, index) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <m${index}>\r\n\r\n` +
      `GET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject\r\n\r\n`).join("") + `--${boundary}--`;
    const response = await request("https://gmail.googleapis.com/batch/gmail/v1", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/mixed; boundary=" + boundary }, body,
      signal: AbortSignal.timeout(20_000), redirect: "manual", cache: "no-store",
    });
    if (!response.ok) throw new Error("Gmail batch request returned HTTP " + response.status);
    let oldest = Infinity;
    for (const part of (await response.text()).split(/\r?\n--batch_/)) {
      const start = part.indexOf("{");
      const end = part.lastIndexOf("}");
      if (start < 0 || end < start) continue;
      try {
        const message = JSON.parse(part.slice(start, end + 1)) as { internalDate?: string; payload?: { headers?: Header[] } };
        const date = Number(message.internalDate ?? 0);
        if (date) oldest = Math.min(oldest, date);
        if (date >= sinceMs && unsubscribeSubject.test(header(message.payload?.headers, "subject"))) {
          const from = senderAddress(header(message.payload?.headers, "from"));
          if (from.includes("@")) found.add(from);
        }
      } catch {
        // Skip parts that are not message metadata.
      }
    }
    if (oldest < sinceMs || !list.nextPageToken) break;
    pageToken = list.nextPageToken;
  }
  return [...found];
}
