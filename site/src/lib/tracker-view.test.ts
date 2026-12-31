import assert from "node:assert/strict";
import test from "node:test";
import { countsAfterRemoval, localDay } from "./tracker-view.ts";

function inZone(zone: string, run: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

test("localDay gives the local day on both sides of midnight, not the ISO prefix", () => {
  inZone("America/Los_Angeles", () => {
    assert.equal(localDay("2026-12-29T07:59:59+00:00"), "2026-12-28");
    assert.equal(localDay("2026-12-29T08:00:00+00:00"), "2026-12-29");
  });
  inZone("Asia/Kolkata", () => {
    assert.equal(localDay("2026-12-28T18:29:59.123456+00:00"), "2026-12-28");
    assert.equal(localDay("2026-12-28T18:30:00+00:00"), "2026-12-29");
  });
  inZone("Pacific/Kiritimati", () => assert.equal(localDay("2026-12-31T10:00:00Z"), "2027-01-01"));
  inZone("UTC", () => assert.equal(localDay("2026-01-05T00:00:00Z"), "2026-01-05"));
});

test("localDay keeps a date-only value and gives an empty string for no date", () => {
  inZone("America/Los_Angeles", () => assert.equal(localDay("2026-12-29"), "2026-12-29"));
  assert.equal(localDay(null), "");
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("countsAfterRemoval lowers the total and only the removed row's status", () => {
  const statusCounts = { saved: 2, applied: 1, interviewing: 0, offer: 0, rejected: 0, withdrawn: 0 };
  assert.deepEqual(countsAfterRemoval(3, statusCounts, "applied"), {
    total: 2, statusCounts: { ...statusCounts, applied: 0 },
  });
  assert.equal(statusCounts.applied, 1);
});

test("countsAfterRemoval never goes below zero when the counts were stale", () => {
  const statusCounts = { saved: 0, applied: 0, interviewing: 0, offer: 0, rejected: 0, withdrawn: 0 };
  assert.deepEqual(countsAfterRemoval(0, statusCounts, "saved"), { total: 0, statusCounts });
});
