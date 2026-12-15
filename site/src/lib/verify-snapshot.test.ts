import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySnapshot } from './verify-snapshot.ts';

const NOW = 1_700_000_000_000;
const STALE = NOW - 48 * 60 * 60 * 1000 - 1;

const makeRow = (ts: number, generatedMs = ts) => ({
  generated_ms: generatedMs,
  payload: {
    posting: { updated: ts, checked: 3, total: 10, failed: 0, jobs: {} },
    simplify: { updated: ts, closed: [], offers: [] },
    vanshb03: { updated: ts, closed: [], offers: [] },
  },
});

test('accepts valid snapshot', () => {
  assert.doesNotThrow(() => verifySnapshot(makeRow(NOW), NOW));
});

test('throws on null input', () => {
  assert.throws(() => verifySnapshot(null, NOW));
});

test('throws on stale aggregate older than 48 hours', () => {
  assert.throws(() => verifySnapshot(makeRow(STALE), NOW));
});

test('throws on mismatched generated_ms', () => {
  assert.throws(() => verifySnapshot(makeRow(NOW, NOW - 1), NOW));
});

test('requires both aggregate sources even when board data is current', () => {
  const row = makeRow(NOW);
  row.payload.simplify.updated = STALE;
  assert.throws(() => verifySnapshot(row, NOW), /simplify/);
  row.payload.simplify.updated = NOW;
  row.payload.vanshb03.updated++;
  assert.throws(() => verifySnapshot(row, NOW), /vanshb03/);
});

test('rejects impossible coverage counts', () => {
  const row = makeRow(NOW);
  row.payload.posting.checked = 11;
  assert.throws(() => verifySnapshot(row, NOW));
});

test("warns twelve hours before the first component expires", () => {
  const row = makeRow(NOW);
  row.payload.simplify.updated -= 36 * 3600_000;
  const summary = verifySnapshot(row, NOW);
  assert.equal(summary.refreshDue, true);
  assert.equal(summary.firstExpiry, new Date(NOW + 12 * 3600_000).toISOString());
  row.payload.simplify.updated++;
  assert.equal(verifySnapshot(row, NOW).refreshDue, false);
});
