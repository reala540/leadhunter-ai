import assert from "node:assert/strict";
import { test } from "node:test";
import { pageNumbers } from "../app/components/pager";

test("page numbers: all of them when few, the first, last and nearby ones when many", () => {
  assert.deepEqual(pageNumbers(1, 1), [1]);
  assert.deepEqual(pageNumbers(2, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(pageNumbers(1, 20), [1, 2, 3, "gap", 20]);
  assert.deepEqual(pageNumbers(10, 20), [1, "gap", 8, 9, 10, 11, 12, "gap", 20]);
  assert.deepEqual(pageNumbers(20, 20), [1, "gap", 18, 19, 20]);
  assert.deepEqual(pageNumbers(4, 7), [1, 2, 3, 4, 5, 6, 7], "no … for a gap of nothing");
});
