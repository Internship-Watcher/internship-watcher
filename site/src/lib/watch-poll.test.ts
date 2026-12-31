import test from 'node:test';
import assert from 'node:assert/strict';
import { checkResponse, checkWatchBatch, clearReadOnPage, lateWatchHits, pageWatchHits, RateLimitedError } from './watch-poll.ts';
import { parseWatch, startWatch, type Watch, type WatchHit } from './watch-state.ts';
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

test('backlog is bounded to five pages and resumes from the saved watch without replay', async () => {
  const many = Array.from({ length: 650 }, (_, i) => ({ ...hits[0], id: String(i).padStart(4, '0') }));
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits(many, t0, cursor);
  const reload = (watch: Watch) => parseWatch(JSON.stringify(watch), query => query)!;
  const first = await checkWatchBatch(startWatch('/', t0, [], false, false), fetchPage);
  assert.equal(first.fresh.length, 500);
  assert.equal(first.more, true);
  assert.equal(first.watch.unreadOverflow, true);
  const second = await checkWatchBatch(reload(first.watch), fetchPage);
  assert.equal(second.fresh.length, 150);
  const saved = reload(second.watch);
  assert.equal((await checkWatchBatch(saved, fetchPage)).fresh.length, 0);
  // The saved position alone also prevents a replay, without the list of seen jobs.
  assert.equal((await checkWatchBatch({ ...saved, seen: [] }, fetchPage)).fresh.length, 0);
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

test('a watch started at the newest loaded match alerts only on jobs loaded later', async () => {
  const page = pageWatchHits(hits, t0, null);
  assert.equal(page.more, true);
  assert.deepEqual(page.tip, { firstSeen: hits[149].firstSeen, id: hits[149].id });
  assert.equal(pageWatchHits([], t0, null).tip, null);
  // The server clock is already past both new jobs; the snapshot had not loaded them yet.
  const added = [{ ...hits[0], id: '150' }, { ...hits[0], id: 'later', firstSeen: new Date(t0 + 2000).toISOString() }];
  const started = { ...startWatch('/', t0, [], false, false), cursor: page.tip };
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits([...hits, ...added], t0, cursor);
  const checked = await checkWatchBatch(started, fetchPage);
  assert.deepEqual(checked.fresh.map(hit => hit.id), ['150', 'later']);
  assert.deepEqual((await checkWatchBatch(checked.watch, fetchPage)).fresh, []);
});

test('a pay-filtered watch alerts once on a job whose pay details arrive in a later index', async () => {
  const job = (id: string, offset: number) => ({ ...hits[0], id, firstSeen: new Date(t0 + offset).toISOString() });
  const jobs = [job('a', 60_000), job('b', 120_000)];
  let index = { updated: t0 + 30_000, paid: new Set(['b']) }; // built before job a appeared
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null, indexAt?: number) => {
    const matches = jobs.filter(hit => index.paid.has(hit.id));
    return { ...pageWatchHits(matches, t0, cursor), ...lateWatchHits(matches, t0, cursor, indexAt ?? null, index.updated), indexAt: index.updated };
  };
  const first = await checkWatchBatch(startWatch('/?pay=1', t0, [], false, false), fetchPage);
  assert.deepEqual(first.fresh.map(hit => hit.id), ['b']);
  index = { updated: t0 + 180_000, paid: new Set(['a', 'b']) }; // the next rebuild finds pay for a
  const second = await checkWatchBatch(first.watch, fetchPage);
  assert.deepEqual(second.fresh.map(hit => hit.id), ['a']);
  const third = await checkWatchBatch(second.watch, fetchPage);
  assert.deepEqual(third.fresh, []);
});

test('a 429 backs off for Retry-After, bounded, and is not a generic failure', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const limited = (retryAfter: string | null) => checkResponse(new Response(null, { status: 429, headers: retryAfter === null ? {} : { 'Retry-After': retryAfter } }), now);
  assert.ok(limited('30') instanceof RateLimitedError);
  assert.equal((limited('30') as RateLimitedError).retryAt, now + 30_000);
  assert.equal((limited('86400') as RateLimitedError).retryAt, now + 600_000);
  assert.equal((limited('0') as RateLimitedError).retryAt, now + 5_000);
  assert.equal((limited(null) as RateLimitedError).retryAt, now + 60_000);
  assert.equal((limited('Thu, 01 Jan 2026 00:02:00 GMT') as RateLimitedError).retryAt, now + 120_000);
  assert.equal((limited('junk') as RateLimitedError).retryAt, now + 60_000);
  assert.equal(checkResponse(new Response(null, { status: 200 }), now), null);
  const other = checkResponse(new Response(null, { status: 500 }), now);
  assert.ok(other instanceof Error && !(other instanceof RateLimitedError));
});

test('a 429 mid-batch propagates without recording hits', async () => {
  const err = new RateLimitedError(t0 + 30_000);
  await assert.rejects(checkWatchBatch(startWatch('/', t0, [], false, false), async () => { throw err; }), error => error === err);
});

test("a v1.1.0 cursor rechecks the reordered tie without replaying a seen opening", async () => {
  const old = { ...hits[0], id: "ashby:acme:1" };
  const grouped = { ...old, id: "z8hsC_F9OMSU1sJO" };
  const unseen = { ...hits[1], id: "A8hsC_F9OMSU1sJO" };
  const watch = { ...startWatch("/", t0, [old], false, true), cursor: { id: old.id, firstSeen: old.firstSeen } };
  const fetchPage = async (cursor: { firstSeen: string; id: string } | null) => pageWatchHits([grouped, unseen], t0, cursor);
  let lookups = 0;
  const resolve = async (ids: string[]) => {
    assert.deepEqual(ids, [old.id]);
    lookups++;
    return new Map([[old.id, grouped.id]]);
  };

  const first = await checkWatchBatch(watch, fetchPage, resolve);
  assert.deepEqual(first.fresh, [unseen]);
  assert.deepEqual(first.watch.seen, [grouped.id, unseen.id]);
  assert.deepEqual(first.watch.cursor, { id: grouped.id, firstSeen: grouped.firstSeen });
  const second = await checkWatchBatch(first.watch, fetchPage, resolve);
  assert.deepEqual(second.fresh, []);
  assert.equal(lookups, 1);
});

test("watch polling and network failures use five-minute intervals", async () => {
  const { WATCH_INTERVAL_MS, watchRetryAt } = await import("./watch-poll.ts");
  assert.equal(WATCH_INTERVAL_MS, 300_000);
  assert.equal(watchRetryAt(new Error("network"), 1000), 301_000);
  assert.equal(watchRetryAt(new RateLimitedError(2000), 1000), 301_000);
  assert.equal(watchRetryAt(new RateLimitedError(400_000), 1000), 400_000);
});

test("a full scan can alert on a job deferred by an earlier incremental scan", () => {
  const old = { ...hits[0], firstSeen: new Date(t0 + 60_000).toISOString() };
  const newer = t0 + 12 * 3600_000;
  const cursor = { id: "last", firstSeen: new Date(newer).toISOString() };
  assert.deepEqual(lateWatchHits([old], t0, cursor, newer - 600_000, newer, null, newer).late, [old]);
});
