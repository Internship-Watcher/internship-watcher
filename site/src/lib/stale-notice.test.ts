import assert from "node:assert/strict";
import test from "node:test";
import { staleNotice } from "./stale-notice.ts";

const now = 1_800_000_000_000;
test("no notice for fresh or unknown data", () => {
  assert.equal(staleNotice(now - 10 * 60_000, now), null);
  assert.equal(staleNotice(null, now), null);
});
test("honest age once data is more than 30 minutes old", () => {
  assert.match(staleNotice(now - 45 * 60_000, now)!, /45 minutes ago/);
  assert.match(staleNotice(now - 3 * 3600_000, now)!, /3 hours ago/);
  assert.match(staleNotice(now - 50 * 3600_000, now)!, /2 days ago/);
});
