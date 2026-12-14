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

export async function checkWatchBatch(watch: Watch, fetchPage: (cursor: WatchCursor | null) => Promise<{ hits: WatchHit[]; more: boolean }>) {
  let next = watch;
  let more = false;
  const fresh: WatchHit[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage(next.cursor ?? null);
    more = result.more;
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
