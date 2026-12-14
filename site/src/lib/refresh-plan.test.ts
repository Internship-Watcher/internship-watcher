import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshPlan } from "./refresh-plan.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 10 * DAY;
const fresh = { updated: NOW - DAY + 1 };

test("a missing, invalid, future, or 24-hour-old posting requests a full refresh", () => {
  const freshStatus = fresh;
  for (const posting of [null, {}, { updated: "bad" }, { updated: NOW + 1 }, { updated: NOW - DAY }]) {
    assert.equal(refreshPlan(NOW, posting, freshStatus, freshStatus), "full");
  }
});

test("a fresh posting with either stale or invalid status file requests a status refresh", () => {
  for (const [simplify, vansh] of [
    [null, fresh],
    [fresh, null],
    [{ updated: "bad" }, fresh],
    [fresh, {}],
    [{ updated: NOW + 1 }, fresh],
    [fresh, { updated: NOW + 1 }],
    [{ updated: NOW - DAY }, fresh],
    [fresh, { updated: NOW - DAY }],
  ]) {
    assert.equal(refreshPlan(NOW, fresh, simplify, vansh), "status");
  }
});

test("fresh posting and status files skip the refresh", () => {
  assert.equal(refreshPlan(NOW, fresh, fresh, fresh), "skip");
});
