import assert from "node:assert/strict";
import test from "node:test";
import { fillBuckets, formatBucket, niceMax, delta, sessionDelta, sessionValue, formatCount, formatDuration, formatPercent, heatmapGrid, overallStatus, parseRange, parseStatus, rankWidths, rangeWindow } from "./ops.ts";

test("parseRange accepts known ranges and defaults to 7d", () => {
  assert.equal(parseRange("24h"), "24h");
  assert.equal(parseRange("90d"), "90d");
  assert.equal(parseRange("1y"), "7d");
  assert.equal(parseRange(undefined), "7d");
});

test("rangeWindow gives from/to/bucket", () => {
  const now = new Date("2026-12-14T21:20:00Z");
  const day = rangeWindow("24h", now);
  assert.equal(day.bucket, "hour");
  assert.equal(day.to, "2026-12-14T21:20:00.000Z");
  assert.equal(day.from, "2026-12-13T21:20:00.000Z");
  const week = rangeWindow("7d", now);
  assert.equal(week.bucket, "day");
  assert.equal(week.from, "2026-12-07T21:20:00.000Z");
  assert.equal(rangeWindow("90d", now).from, "2026-09-15T21:20:00.000Z");
});

test("delta computes percent change with tone", () => {
  assert.deepEqual(delta(120, 100), { text: "↑ 20.0%", tone: "good" });
  assert.deepEqual(delta(80, 100), { text: "↓ 20.0%", tone: "bad" });
  assert.deepEqual(delta(5, 0), { text: "new", tone: "good" });
  assert.deepEqual(delta(0, 0), { text: "–", tone: "flat" });
  assert.deepEqual(delta(100, 100), { text: "–", tone: "flat" });
});

test("delta for bounce rate is in points and lower is better", () => {
  assert.deepEqual(delta(0.328, 0.37, "points", true), { text: "↓ 4.2 pp", tone: "good" });
  assert.deepEqual(delta(0.4, 0.37, "points", true), { text: "↑ 3.0 pp", tone: "bad" });
});

test("formatters", () => {
  assert.equal(formatCount(12684), "12,684");
  assert.equal(formatCount(null), "–");
  assert.equal(formatDuration(222), "3m 42s");
  assert.equal(formatDuration(42), "42s");
  assert.equal(formatDuration(3700), "1h 1m");
  assert.equal(formatDuration(null), "–");
  assert.equal(formatPercent(0.328), "32.8%");
  assert.equal(formatPercent(undefined), "–");
});

test("rankWidths scales to the largest value", () => {
  assert.deepEqual(rankWidths([{ key: "a", visitors: 200 }, { key: "b", visitors: 50 }], "visitors"), ["100.0%", "25.0%"]);
  assert.deepEqual(rankWidths([{ key: "a", n: 0 }], "n"), ["0.0%"]);
  assert.deepEqual(rankWidths([], "n"), []);
});

test("heatmapGrid fills a 7x24 grid and finds the max", () => {
  const g = heatmapGrid([{ dow: 1, hour: 9, visitors: 4 }, { dow: 1, hour: 9, visitors: 1 }, { dow: 9, hour: 0, visitors: 7 }]);
  assert.equal(g.cells.length, 7);
  assert.equal(g.cells[0].length, 24);
  assert.equal(g.cells[1][9], 5);
  assert.equal(g.max, 5);
});

const sample = {
  version: 1, generated_at: "2026-12-14T21:20:00Z", last_check_at: "2026-12-14T21:20:00Z", days: {},
  components: [
    { id: "pipeline", name: "Pipeline", state: "operational", last_run_at: "2026-12-14T21:10:00Z", last_success_at: "2026-12-14T21:12:00Z", stale: false, last_check_at: null, detail: "Last run succeeded" },
    { id: "discord-bot", name: "Legacy Discord bot", state: "outage", last_run_at: null, last_success_at: null, stale: false, last_check_at: null, detail: "Last run failed" },
  ],
};

test("parseStatus validates the worker shape", () => {
  const s = parseStatus(sample);
  assert.ok(s);
  assert.equal(s.components.length, 2);
  assert.equal(s.components[1].lastRunAt, null);
  assert.equal(parseStatus(null), null);
  assert.equal(parseStatus({ version: 1 }), null);
  assert.equal(parseStatus({ ...sample, components: [{ id: 1 }] }), null);
});

test("parseStatus coerces unknown states to unknown", () => {
  const s = parseStatus({ ...sample, components: [{ ...sample.components[0], state: "weird" }] });
  assert.equal(s?.components[0].state, "unknown");
});

test("overallStatus is the worst component state", () => {
  assert.equal(overallStatus(parseStatus(sample)!.components), "outage");
  assert.equal(overallStatus([{ state: "operational" }, { state: "degraded" }]), "degraded");
  assert.equal(overallStatus([{ state: "operational" }, { state: "unknown" }]), "unknown");
  assert.equal(overallStatus([{ state: "operational" }]), "operational");
  assert.equal(overallStatus([]), "unknown");
});

test("niceMax rounds the axis top up to 1/2/5 steps", () => {
  assert.equal(niceMax(0), 4);
  assert.equal(niceMax(2280), 2500);
  assert.equal(niceMax(142), 200);
  assert.equal(niceMax(7), 10);
  assert.equal(niceMax(3), 4);
});

test("formatBucket labels UTC hour and day buckets", () => {
  assert.equal(formatBucket("2026-12-08T00:00:00+00:00", "day"), "Dec 08");
  assert.equal(formatBucket("2026-12-08T14:00:00Z", "hour"), "14:00");
  assert.equal(formatBucket("nonsense", "day"), "");
});

test("bounce fractions display as percentages and change in percentage points", () => {
  assert.equal(formatPercent(0.5), "50.0%");
  assert.equal(delta(0.5, 0.4, "points", true).text, "↑ 10.0 pp");
});

test("fillBuckets keeps quiet hours as zero bars in time order", () => {
  const rows = [{ t: "2026-12-14T23:00:00+00:00", views: 3, visitors: 2 }, { t: "2026-12-14T01:00:00+00:00", views: 1, visitors: 1 }];
  const filled = fillBuckets(rows, "2026-12-14T00:20:00Z", "2026-12-15T00:20:00Z", "hour", { views: 0, visitors: 0 });
  assert.equal(filled.length, 25);
  assert.equal(formatBucket(filled[0].t, "hour"), "00:00");
  assert.deepEqual(filled[1], rows[1]);
  assert.deepEqual(filled[23], rows[0]);
  assert.deepEqual(filled[24], { t: "2026-12-15T00:00:00.000Z", views: 0, visitors: 0 });
  assert.equal(filled.filter((r) => r.views === 0).length, 23);
});

test("fillBuckets fills days, ends before an exact boundary and keeps unexpected rows", () => {
  const days = fillBuckets([{ t: "2026-12-10", n: 4 }], "2026-12-08T00:00:00Z", "2026-12-11T00:00:00Z", "day", { n: 0 });
  assert.deepEqual(days.map((r) => [formatBucket(r.t, "day"), r.n]), [["Dec 08", 0], ["Dec 09", 0], ["Dec 10", 4]]);
  const outside = fillBuckets([{ t: "2026-12-11", n: 1 }], "2026-12-10T05:00:00Z", "2026-12-11T00:00:00Z", "day", { n: 0 });
  assert.deepEqual(outside.map((r) => r.n), [0, 1]);
  assert.deepEqual(fillBuckets<{ t: string; n: number }>([], "bad", "2026-12-11T00:00:00Z", "day", { n: 0 }), []);
});

test("session rates have no value or change without visits in that window", () => {
  assert.equal(sessionValue(0, 0), null);
  assert.equal(sessionValue(0.5, 4), 0.5);
  assert.equal(sessionDelta(0.5, 0, 4, 0, "points", true), undefined, "no previous visits is not a 0% baseline");
  assert.equal(sessionDelta(0, 0.5, 0, 4, "points", true), undefined);
  assert.deepEqual(sessionDelta(0.5, 0.4, 4, 5, "points", true), { text: "↑ 10.0 pp", tone: "bad" });
  assert.deepEqual(sessionDelta(120, 100, 4, 5), { text: "↑ 20.0%", tone: "good" });
});
