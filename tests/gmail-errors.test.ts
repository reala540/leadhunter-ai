import assert from "node:assert/strict";
import { test } from "node:test";
import { isDailyLimit, isRateLimit, sendEmail } from "../lib/gmail";

const email = { from: "me@example.org", fromName: "Me", to: "you@example.org", subject: "Hi", body: "Hello" };
const gmailSays = (status: number, reason: string, message: string): typeof fetch => async () =>
  Response.json({ error: { code: status, message, errors: [{ reason, message }] } }, { status });

test("Gmail's 'slow down' 403 is recognised and its reason kept", async () => {
  const error = await sendEmail("token", email, gmailSays(403, "rateLimitExceeded", "Rate Limit Exceeded")).catch((failure) => failure);
  assert.match(error.message, /HTTP 403 \(rateLimitExceeded\): Rate Limit Exceeded/);
  assert.equal(isRateLimit(error), true);
  assert.equal(isDailyLimit(error), false);
  const busy = await sendEmail("token", email, gmailSays(429, "", "Too many requests")).catch((failure) => failure);
  assert.equal(isRateLimit(busy), true);
});

test("Gmail's daily limit and real refusals are told apart", async () => {
  const daily = await sendEmail("token", email, gmailSays(403, "dailyLimitExceeded", "Daily sending quota exceeded")).catch((failure) => failure);
  assert.equal(isDailyLimit(daily), true);
  const scope = await sendEmail("token", email, gmailSays(403, "insufficientPermissions", "Insufficient Permission")).catch((failure) => failure);
  assert.equal(isRateLimit(scope), false, "a missing permission is a real error, not 'slow down'");
  assert.match(scope.message, /insufficientPermissions/);
});

test("Gmail sign-in problems: only Google's invalid_grant means reconnect; temporary failures are retried once", async () => {
  const { accessTokenWithExpiry, tokenProblem, GoogleTokenError } = await import("../lib/gmail");
  process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
  assert.equal(tokenProblem(new GoogleTokenError("invalid_grant", 400)).kind, "revoked");
  assert.match(tokenProblem(new GoogleTokenError("invalid_grant", 400)).message, /Reconnect Gmail/);
  assert.equal(tokenProblem(new GoogleTokenError("invalid_client", 401)).kind, "setup");
  for (const error of [new GoogleTokenError("http_503", 503), new GoogleTokenError("rate_limit_exceeded", 429), new TypeError("fetch failed")]) {
    assert.equal(tokenProblem(error).kind, "temporary");
    assert.doesNotMatch(tokenProblem(error).message, /Reconnect/, "a blip never tells you to reconnect");
  }
  // Busy once, then fine: retried, and the expiry is reported so the pass can be reused for its hour.
  let calls = 0;
  const flaky = (async () => (++calls === 1 ? new Response("{}", { status: 503 })
    : new Response(JSON.stringify({ access_token: "a1", expires_in: 3599 }), { status: 200 }))) as unknown as typeof fetch;
  const pass = await accessTokenWithExpiry("refresh", flaky, 1);
  assert.equal(pass.token, "a1");
  assert.equal(calls, 2);
  assert.ok(pass.expiresAt.getTime() > Date.now() + 3500_000);
  // Revoked: not retried.
  calls = 0;
  const revoked = (async () => { calls++; return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }); }) as unknown as typeof fetch;
  await assert.rejects(accessTokenWithExpiry("refresh", revoked, 1), (error: unknown) => tokenProblem(error).kind === "revoked");
  assert.equal(calls, 1);
});
