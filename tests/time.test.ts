import assert from "node:assert/strict";
import { test } from "node:test";
import { dualTime, dualTimeText } from "../lib/time";

test("times show US Eastern first and Kenyan time below, across daylight saving", () => {
  const winter = dualTime("2026-11-21T20:35:00Z")!;
  assert.equal(winter.us, "Sat, Nov 21, 2026, 3:35 PM EST");
  assert.equal(winter.kenya, "Kenya: Sat, Nov 21, 11:35 PM EAT");
  const summer = dualTime("2026-07-04T16:00:00Z")!;
  assert.equal(summer.us, "Sat, Jul 4, 2026, 12:00 PM EDT", "summer time in New York");
  assert.equal(summer.kenya, "Kenya: Sat, Jul 4, 7:00 PM EAT");
  assert.equal(dualTime("not a date"), null);
  assert.equal(dualTimeText(null), "—");
});

test("while sending, the inbox is checked for unsubscribes at most every 10 minutes", async () => {
  const { unsubscribeCheckDue } = await import("../lib/quota");
  const now = Date.parse("2026-11-24T12:00:00Z");
  assert.equal(unsubscribeCheckDue(null, now), true, "never checked: check now (start of the first run)");
  assert.equal(unsubscribeCheckDue("2026-11-24T11:55:00Z", now), false, "5 minutes ago: not yet");
  assert.equal(unsubscribeCheckDue("2026-11-24T11:50:00Z", now), true, "10 minutes ago: check");
  assert.equal(unsubscribeCheckDue("2026-11-24T08:00:00Z", now), true, "a new run hours later checks first");
  assert.equal(unsubscribeCheckDue("not a date", now), true, "unreadable: check");
  assert.equal(unsubscribeCheckDue("2026-11-25T12:00:00Z", now), true, "a time in the future (clock error): check");
});
