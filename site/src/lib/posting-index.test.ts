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
