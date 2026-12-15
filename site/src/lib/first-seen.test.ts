import test from 'node:test';
import assert from 'node:assert/strict';
import { formatFirstSeen } from './first-seen.ts';

test('a valid timestamp renders a label and an ISO datetime', () => {
  const found = formatFirstSeen('2026-01-01T12:30:00Z');
  assert.ok(found);
  assert.equal(found.iso, '2026-01-01T12:30:00.000Z');
  assert.match(found.label, /2026/);
});

test('an invalid or missing timestamp renders nothing and does not throw', () => {
  for (const value of ['', 'not a date', undefined, null, '0000-99-99'])
    assert.equal(formatFirstSeen(value as string), null);
});
