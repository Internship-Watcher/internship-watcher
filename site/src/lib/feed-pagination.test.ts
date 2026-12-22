import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRoles, pageWindow } from "./feed-pagination.ts";

const time = "2026-12-11T16:17:18.234567+00:00";
const rows = ["a","b","c"].map(id => ({ id, first_seen: time }));
const cursor = { id: "b", firstSeen: time };

test("ties continue after the exact ID even when new jobs arrive", () => {
  assert.deepEqual(pageWindow(rows, 2), { items: rows.slice(0, 2), hasMore: true });
  assert.deepEqual(pageWindow([{ id: "0", first_seen: time }, ...rows], 2, cursor), { items: rows.slice(2), hasMore: false });
});

test("a disappearing cursor does not restart or skip the next tied or older job", () => {
  const older = { id: "a", first_seen: "2026-12-11T16:17:18.234566+00:00" };
  assert.deepEqual(pageWindow([rows[0], rows[2], older], 1, cursor), { items: [rows[2]], hasMore: true });
  assert.deepEqual(pageWindow([older], 1, cursor), { items: [older], hasMore: false });
  assert.deepEqual(pageWindow([rows[0]], 2, cursor), { items: [], hasMore: false });
});

test("the next page skips shown roles, keeps ones that moved up, and ignores roles added since the page loaded", () => {
  const role = (roleId: string, firstSeenMs: number) => ({ roleId, firstSeenMs });
  const refreshed = [role("added-later", 200), role("moved-up", 90), role("shown", 80), role("next", 70), role("last", 60)];
  assert.deepEqual(nextRoles(refreshed, ["shown", "closed"], 100, 2),
    { items: [refreshed[1], refreshed[3]], hasMore: true });
  assert.deepEqual(nextRoles(refreshed, ["shown", "moved-up", "next"], 100, 2), { items: [refreshed[4]], hasMore: false });
});
