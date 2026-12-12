import { test } from "node:test";
import assert from "node:assert/strict";
import { afterRow, pageWindow } from "./feed-pagination.ts";

test("cursor follows timestamp descending and ID ascending, preserving precision and quoting", () => {
  const time = "2026-12-11T16:17:18.234567+00:00";
  assert.equal(afterRow({ firstSeen: time, id: 'board:(a,b)"' }),
    `first_seen.lt."${time}",and(first_seen.eq."${time}",id.gt."board:(a,b)\\"")`);
});

test("the extra record determines continuation independently of the reported total", () => {
  assert.deepEqual(pageWindow([1, 2, 3], 2), { items: [1, 2], hasMore: true });
  assert.deepEqual(pageWindow([1, 2], 2), { items: [1, 2], hasMore: false });
  assert.deepEqual(pageWindow([], 2), { items: [], hasMore: false });
});
