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
