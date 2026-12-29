import test from 'node:test';
import assert from 'node:assert/strict';
import { freshMatches, parseWatch, recordHits, startWatch, type WatchHit } from './watch-state.ts';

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

test("a role whose oldest opening changes cannot alert again after 500 other roles", () => {
  const watch = startWatch("/", t0, [hit("repeated", t1)], false, true);
  const laterHits = Array.from({ length: 501 }, (_, i) => hit(`other-${i}`, t1));
  const stored = parseWatch(JSON.stringify(recordHits(watch, laterHits).watch), query => query)!;
  assert.deepEqual(recordHits(stored, [hit("repeated", "2026-01-02T00:00:00Z")]).fresh, []);
});

test("recording a grouped hit translates saved v1.1.0 opening IDs before deduplication", () => {
  const old = hit("ashby:acme:1", t1);
  const newerOpening = hit("lever:acme:2", t1);
  const role = hit("b8hsC_F9OMSU1sJO", t1);
  const stored = parseWatch(JSON.stringify({
    ...startWatch("/", t0, [old, newerOpening], false, true),
    unread: [old, newerOpening], cursor: old,
  }), query => query)!;
  const aliases = new Map([[old.id, role.id], [newerOpening.id, role.id]]);

  const result = recordHits(stored, [role], aliases);
  assert.deepEqual(result.fresh, []);
  assert.deepEqual(result.watch.seen, [role.id]);
  assert.deepEqual(result.watch.cursor, { id: role.id, firstSeen: t1 });
  assert.deepEqual(result.watch.unread, [{ ...old, id: role.id }]);
  assert.strictEqual(recordHits(result.watch, [], aliases).watch, result.watch);
});
