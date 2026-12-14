import test from 'node:test';
import assert from 'node:assert/strict';
import { freshMatches, type WatchHit } from './watch-state.ts';

const hit = (id: string, firstSeen: string): WatchHit => ({ id, firstSeen, company: 'Acme', title: `Role ${id}` });
const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const t1 = '2026-01-01T00:00:01.000Z';

test('excludes old, equal, and malformed times while retaining order', () => {
  const hits = [
    hit('old', '2025-12-31T23:59:59.999Z'),
    hit('eq', '2026-01-01T00:00:00.000Z'),
    hit('bad', 'not-iso'),
    hit('empty', ''),
    hit('b', '2026-01-01T00:00:05.000Z'),
    hit('a', t1),
  ];
  assert.deepEqual(freshMatches(hits, t0, []), [hit('b', '2026-01-01T00:00:05.000Z'), hit('a', t1)]);
});

test('deduplicates batches, keeps same-timestamp ids, and skips seen on replay', () => {
  const batch = [hit('1', t1), hit('2', t1), hit('1', '2026-01-01T00:00:02.000Z')];
  const first = freshMatches(batch, t0, []);
  assert.deepEqual(first, [hit('1', t1), hit('2', t1)]);
  const seen = first.map((h) => h.id);
  assert.deepEqual(freshMatches([...batch, hit('3', t1)], t0, seen), [hit('3', t1)]);
});

test('does not mutate hits or seen inputs', () => {
  const hits = Object.freeze([Object.freeze(hit('1', t1)), Object.freeze(hit('1', t1))]) as WatchHit[];
  const seen = Object.freeze(['0']);
  const snap = structuredClone(hits);
  const out = freshMatches(hits, t0, seen);
  assert.notEqual(out, hits);
  assert.deepEqual(out, [hit('1', t1)]);
  assert.deepEqual(hits, snap);
  assert.deepEqual(seen, ['0']);
});
