import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateStatus } from "./listing-status.ts";

test("only exact inactive rows close known IDs with the matching source prefix", () => {
  const feedIds = new Set(["simplify:1", "simplify:2", "vanshb03:3"]);
  assert.deepEqual(aggregateStatus("simplify", [
    { id: "1", active: false },
    { id: "2", active: 0 },
    { id: "3", active: false },
    { id: "missing", active: false },
    { id: "other:4", active: false },
    { id: "simplify:5", active: false },
  ], feedIds), { closed: ["simplify:1"], offers: [] });
});

test("offers require exact active true and the exact sponsorship value", () => {
  assert.deepEqual(aggregateStatus("vanshb03", [
    { id: "1", active: true, sponsorship: "Offers Sponsorship" },
    { id: "2", active: true, sponsorship: "offers sponsorship" },
    { id: "3", active: 1, sponsorship: "Offers Sponsorship" },
  ], new Set(["vanshb03:1", "vanshb03:2", "vanshb03:3"])), {
    closed: [], offers: ["vanshb03:1"],
  });
});

test("active wins when duplicate rows mark the same ID active and inactive", () => {
  assert.deepEqual(aggregateStatus("simplify", [
    { id: "1", active: false },
    { id: "1", active: true },
  ], new Set(["simplify:1"])), { closed: [], offers: [] });
});

test("malformed rows and missing or wrong-source IDs are ignored", () => {
  assert.deepEqual(aggregateStatus("simplify", [
    null,
    undefined,
    "simplify:1",
    {},
    { id: null, active: false },
    { id: "1", active: false },
    { id: "1", active: false },
    { id: "1", active: true, sponsorship: "Offers Sponsorship" },
  ], new Set(["simplify:1"])), { closed: [], offers: ["simplify:1"] });
});


test("a schema change cannot erase the last valid source status", () => {
  assert.throws(() => aggregateStatus("simplify", [{ id: "1", active: "false" }], new Set()), /No valid/);
});
