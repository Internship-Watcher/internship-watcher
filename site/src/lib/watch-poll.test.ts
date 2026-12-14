import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWatchBatch, clearReadOnPage, pageWatchHits } from './watch-poll.ts';
import { startWatch, type WatchHit } from './watch-state.ts';
import { parseFilters } from './feed.ts';
import { watchQuery } from './watch-store.ts';

const t0 = Date.parse('2026-01-01T00:00:00Z');
const hits: WatchHit[] = Array.from({ length: 150 }, (_, i) => ({ id: String(i).padStart(3, '0'), firstSeen: new Date(t0 + 1000).toISOString(), company: 'Acme', title: `Role ${i}` }));

test('150 matches across checks are surfaced once, including identical timestamps', async () => {
  let watch = startWatch('/', t0, [], false, false);
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits(hits, t0, cursor);
  const first = await checkWatchBatch(watch, fetchPage);
  watch = first.watch;
  const second = await checkWatchBatch(watch, fetchPage);
  assert.equal(first.fresh.length + second.fresh.length, 150);
  assert.equal(new Set([...first.fresh, ...second.fresh].map(hit => hit.id)).size, 150);
  assert.equal(second.fresh.length, 0);
});

test('clears read hits for the watched query regardless of posted window', () => {
  const filters = parseFilters({ posted: '7d', q: 'engineer' });
  const watch = { ...startWatch(watchQuery(filters), t0, [], false, false), unread: [hits[0]] };
  assert.deepEqual(clearReadOnPage(watch, filters, t0 + 2000).unread, []);
});

 test('backlog is bounded to five pages and resumes without replay after seen ids expire', async () => {
  const many = Array.from({ length: 650 }, (_, i) => ({ ...hits[0], id: String(i).padStart(4, '0') }));
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits(many, t0, cursor);
  const first = await checkWatchBatch(startWatch('/', t0, [], false, false), fetchPage);
  assert.equal(first.fresh.length, 500);
  assert.equal(first.more, true);
  assert.equal(first.watch.unreadOverflow, true);
  const second = await checkWatchBatch(first.watch, fetchPage);
  assert.equal(second.fresh.length, 150);
  assert.equal((await checkWatchBatch(second.watch, fetchPage)).fresh.length, 0);
});

test('matches arriving between checks are all surfaced exactly once', async () => {
  const later = Array.from({ length: 100 }, (_, i) => ({ ...hits[0], id: `n${String(i).padStart(3, '0')}`, firstSeen: new Date(t0 + 60_000 + i).toISOString() }));
  let live = hits.slice(0, 50);
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits(live, t0, cursor);
  const first = await checkWatchBatch(startWatch('/', t0, [], false, false), fetchPage);
  live = [...live, ...later];
  const second = await checkWatchBatch(first.watch, fetchPage);
  const ids = [...first.fresh, ...second.fresh].map(hit => hit.id);
  assert.equal(ids.length, 150);
  assert.equal(new Set(ids).size, 150);
});

test('a page reports the newest match so a baseline cursor never skips past unloaded jobs', () => {
  const page = pageWatchHits(hits, t0, null);
  assert.equal(page.more, true);
  assert.deepEqual(page.tip, { firstSeen: hits[149].firstSeen, id: hits[149].id });
  assert.equal(pageWatchHits([], t0, null).tip, null);
});
