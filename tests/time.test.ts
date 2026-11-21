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
