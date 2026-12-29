import assert from "node:assert/strict";
import { test } from "node:test";
import { spaceOf } from "../../prooftex/web/fit.js";

test("多出来的宽度只分给空格；算出来不像空格时不动", () => {
  assert.ok(Math.abs(spaceOf("we train it", 4, 5) - 0.5) < 1e-9);
  assert.equal(spaceOf("word", 2, 2.05), 0);
  assert.equal(spaceOf("word", 2, 3), null);
  assert.equal(spaceOf("a b", 2, 1.9), null);
  assert.equal(spaceOf("a b", 2, 9), null);
});
