import { watchQuery } from './watch-store.ts';
import { recordHits, type Watch, type WatchHit, type WatchCursor } from './watch-state.ts';
import type { FeedFilters } from './feed.ts';

const LIMIT = 100;
const MAX_PAGES = 5;

export function pageWatchHits(hits: WatchHit[], since: number, cursor: WatchCursor | null) {
  const sorted = hits.filter(hit => {
    const time = Date.parse(hit.firstSeen);
    if (cursor) return time > Date.parse(cursor.firstSeen) || (time === Date.parse(cursor.firstSeen) && hit.id > cursor.id);
    return time > since;
  }).sort((a, b) => Date.parse(a.firstSeen) - Date.parse(b.firstSeen) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const newest = sorted.at(-1);
  // The newest match lets a new watch start after everything this snapshot holds, rather than at
  // the server clock, which can run ahead of a cached snapshot and skip jobs it has not loaded yet.
  const tip: WatchCursor | null = newest ? { firstSeen: newest.firstSeen, id: newest.id } : null;
  return { hits: sorted.slice(0, LIMIT), more: sorted.length > LIMIT, tip };
}

// The posting index that pay and sponsorship filters read is rebuilt only a few times a day, so a new job
// can match only after the cursor has passed it. When the index is newer than the one the watch last saw,
// recheck matches at or before the cursor that the older index could have missed. The hour of slack covers
// jobs added while that index was being built; seen ids keep earlier alerts from repeating.
const INDEX_SLACK_MS = 3600_000;

function before(hit: WatchHit, cursor: WatchCursor) {
  const time = Date.parse(hit.firstSeen), at = Date.parse(cursor.firstSeen);
  return time < at || (time === at && hit.id <= cursor.id);
}

export function lateWatchHits(hits: WatchHit[], since: number, cursor: WatchCursor | null, indexAt: number | null, indexUpdated: number) {
  if (!cursor || indexAt === null || !(indexUpdated > indexAt)) return [];
  const from = Math.max(since, indexAt - INDEX_SLACK_MS);
  return hits.filter(hit => Date.parse(hit.firstSeen) > from && before(hit, cursor))
    .sort((a, b) => Date.parse(a.firstSeen) - Date.parse(b.firstSeen) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, LIMIT);
}

type WatchPage = { hits: WatchHit[]; more: boolean; late?: WatchHit[]; indexAt?: number | null };

export async function checkWatchBatch(watch: Watch, fetchPage: (cursor: WatchCursor | null, indexAt?: number) => Promise<WatchPage>) {
  let next = watch;
  let more = false;
  const fresh: WatchHit[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    // Only the first page asks for rechecks, so they are counted once per check.
    const result = await fetchPage(next.cursor ?? null, page === 0 ? next.indexAt ?? undefined : undefined);
    more = result.more;
    if (result.late?.length) {
      const late = recordHits(next, result.late);
      fresh.push(...late.fresh);
      next = late.watch;
    }
    if (typeof result.indexAt === "number") next = { ...next, indexAt: result.indexAt };
    const last = result.hits.at(-1);
    if (more && !last) throw new Error('Invalid watch page');
    const recorded = recordHits(next, result.hits);
    fresh.push(...recorded.fresh);
    next = { ...recorded.watch, cursor: last ? { firstSeen: last.firstSeen, id: last.id } : next.cursor };
    if (!more) break;
  }
  if (more || next.unreadOverflow || fresh.length > 100) next = { ...next, unreadOverflow: true };
  return { watch: next, fresh, more };
}

export function clearReadOnPage(watch: Watch, filters: FeedFilters, pageNow: number): Watch {
  if (watchQuery(filters) !== watch.query) return watch;
  const unread = watch.unread.filter(hit => Date.parse(hit.firstSeen) > pageNow);
  return { ...watch, unread, unreadOverflow: unread.length > 0 && watch.unreadOverflow };
}
