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

export interface OutgoingEmail { from: string; fromName: string; to: string; subject: string; body: string; unsubscribeUrl: string }

export function buildMime(email: OutgoingEmail) {
  const body = Buffer.from(email.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const lines = [
    `From: ${encodeHeader(email.fromName)} <${headerValue(email.from)}>`,
    `To: <${headerValue(email.to)}>`,
    `Subject: ${encodeHeader(email.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    `List-Unsubscribe: <${headerValue(email.unsubscribeUrl)}>`,
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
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

export type ThreadState = "no_reply" | "replied" | "bounced";
export async function threadState(token: string, threadId: string, ownAddress: string, request: typeof fetch = fetch): Promise<ThreadState> {
  const thread = await gmailApi("threads/" + encodeURIComponent(threadId) + "?format=metadata&metadataHeaders=From", token, request) as {
    messages?: { payload?: { headers?: { name: string; value: string }[] } }[];
  };
  const senders = (thread.messages ?? []).slice(1).map((message) =>
    (message.payload?.headers ?? []).find((header) => header.name.toLowerCase() === "from")?.value.toLowerCase() ?? "");
  if (senders.some((from) => /mailer-daemon|postmaster/.test(from))) return "bounced";
  return senders.some((from) => from && !from.includes(ownAddress.toLowerCase())) ? "replied" : "no_reply";
}
