import { test } from "node:test";
import assert from "node:assert/strict";
import { pageWindow } from "./feed-pagination.ts";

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
