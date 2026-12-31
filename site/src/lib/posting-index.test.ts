import assert from "node:assert/strict";
import test from "node:test";
import { feedIndex } from "./posting-index.ts";

const now = 1_800_000_000_000;
const ttl = 48 * 3600_000;
const snapshot = {
  posting: { updated: now, total: 3, checked: 2, jobs: {
    "simplify:1": { pay: "$25/hour" }, "vanshb03:1": { sponsorship: "mentioned" as const },
  } },
  simplify: { updated: now - 1000, closed: ["simplify:1"], offers: ["simplify:2"] },
  vanshb03: { updated: now, closed: [], offers: ["vanshb03:1"] },
};

test("aggregate evidence expires independently without altering cached board data", () => {
  const fresh = feedIndex(snapshot, now);
  assert.deepEqual(fresh.closed, ["simplify:1"]);
  assert.equal(fresh.index?.jobs["simplify:1"], undefined);
  assert.equal(fresh.index?.jobs["simplify:2"].viaFeed, true);
  assert.equal(fresh.index?.jobs["vanshb03:1"].sponsorship, "mentioned");
  const older = feedIndex(snapshot, now + ttl - 1);
  assert.deepEqual(older.closed, []);
  assert.equal(older.index?.jobs["simplify:1"].pay, "$25/hour");
  assert.equal(older.index?.jobs["simplify:2"], undefined);
});

test("cold failure, expired and future data cannot supply posting filters", () => {
  for (const empty of [feedIndex(null, now), feedIndex(snapshot, now + ttl), feedIndex(snapshot, now - 2000)]) {
    assert.deepEqual(empty, { index: null, closed: [] });
  }
});

test("new signals replace older evidence, leave full-scan counts intact, and advance the watch index", () => {
  const baseline = { ...snapshot, posting: { ...snapshot.posting, started: now - 100 } };
  const result = feedIndex(baseline, now + 100, [
    { job_id: "new", scanned_ms: now + 50, signals: { pay: "$40/hour" } },
    { job_id: "vanshb03:1", scanned_ms: now - 101, signals: { sponsorship: "welcome" } },
    { job_id: "simplify:1", scanned_ms: now + 25, signals: {} },
    { job_id: "future", scanned_ms: now + 101, signals: { pay: "$50/hour" } },
  ]);
  assert.equal(result.index?.updated, now + 50);
  assert.equal(result.index?.jobs.new.pay, "$40/hour");
  assert.equal(result.index?.jobs["vanshb03:1"].sponsorship, "mentioned");
  assert.deepEqual(result.index?.hidden["simplify:1"], {});
  assert.equal(result.index?.jobs.future, undefined);
  assert.equal(result.index?.checked, 2);
  assert.equal(result.index?.total, 3);
});

test("fresh signals can stand alone and expire at 48 hours", () => {
  const rows = [{ job_id: "new", scanned_ms: now + 100, signals: { pay: "$40/hour" } }];
  assert.equal(feedIndex(snapshot, now + ttl, rows).index?.jobs.new.pay, "$40/hour");
  assert.equal(feedIndex(snapshot, now + ttl, rows).index?.checked, 0);
  assert.equal(feedIndex(snapshot, now + ttl + 100, rows).index, null);
});

test("a full publication advances the watches even when an overlapping incremental scan finished later", () => {
  const rows = [{ job_id: "new", scanned_ms: now + 100, signals: { pay: "$40/hour" } }];
  const before = feedIndex(snapshot, now + 200, rows);
  const after = feedIndex({ ...snapshot, posting: { ...snapshot.posting, updated: now + 50 } }, now + 300, rows,
    { published: now + 250, fullPublished: now + 250 });
  assert.equal(before.index?.updated, now + 100);
  assert.equal(after.index?.updated, now + 250);
  assert.equal(after.index?.fullUpdated, now + 250);
});
