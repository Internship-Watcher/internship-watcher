import { watchQuery } from './watch-store.ts';
import { isLegacyWatchId, legacyWatchIds, recordHits, type LateCursor, type Watch, type WatchHit, type WatchCursor } from './watch-state.ts';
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

// Pay and sponsorship evidence may arrive after the job itself, so a new job
// can match only after the cursor has passed it. When the index is newer than the one the watch last saw,
// recheck matches at or before the cursor that the older index could have missed. The hour of slack covers
// jobs added while that index was being built; seen ids keep earlier alerts from repeating.
const INDEX_SLACK_MS = 3600_000;
const FULL_SCAN_LOOKBACK_MS = 48 * 3600_000;

function before(hit: WatchHit, cursor: WatchCursor) {
  const time = Date.parse(hit.firstSeen), at = Date.parse(cursor.firstSeen);
  return time < at || (time === at && hit.id <= cursor.id);
}

/** Earliest timestamp a newer posting index can revisit behind the cursor. */
export function lateWatchFrom(since: number, indexAt: number | null, indexUpdated: number | null, fullUpdated: number | null) {
  if (indexAt === null || indexUpdated === null || !(indexUpdated > indexAt)) return null;
  // Incremental scans can advance indexAt while an older job waits for the backup scan.
  const lookback = fullUpdated !== null && fullUpdated > indexAt ? FULL_SCAN_LOOKBACK_MS : INDEX_SLACK_MS;
  return Math.max(since, indexAt - lookback);
}

/** One page of late matches, resuming after `after`. */
export function lateWatchHits(hits: WatchHit[], since: number, cursor: WatchCursor | null, indexAt: number | null, indexUpdated: number,
  after: WatchCursor | null = null, fullUpdated: number | null = null) {
  const from = lateWatchFrom(since, indexAt, indexUpdated, fullUpdated);
  if (!cursor || from === null) return { late: [], lateMore: false };
  const late = hits.filter(hit => Date.parse(hit.firstSeen) > from && before(hit, cursor) && !(after && before(hit, after)))
    .sort((a, b) => Date.parse(a.firstSeen) - Date.parse(b.firstSeen) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { late: late.slice(0, LIMIT), lateMore: late.length > LIMIT };
}

type WatchPage = { hits: WatchHit[]; more: boolean; late?: WatchHit[]; lateMore?: boolean; indexAt?: number | null };

export async function checkWatchBatch(watch: Watch,
  fetchPage: (cursor: WatchCursor | null, indexAt?: number, lateAfter?: LateCursor) => Promise<WatchPage>,
  resolveLegacyIds?: (ids: string[]) => Promise<ReadonlyMap<string, string>>) {
  const legacyIds = resolveLegacyIds ? legacyWatchIds(watch) : [];
  const aliases = resolveLegacyIds && legacyIds.length ? await resolveLegacyIds(legacyIds) : undefined;
  let next = recordHits(watch, [], aliases).watch;
  let more = false;
  const fresh: WatchHit[] = [];
  let lateMore = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    // Rechecks are asked for on the first page, then only until they are drained.
    // The old job order and role ID order disagree within a tie. Replay that
    // timestamp once using a lower bound that sorts before every role ID.
    const cursor = page === 0 && watch.cursor && isLegacyWatchId(watch.cursor.id)
      ? { firstSeen: watch.cursor.firstSeen, id: "!" } : next.cursor ?? null;
    const recheck = page === 0 || lateMore;
    const result = await fetchPage(cursor, recheck ? next.indexAt ?? undefined : undefined, recheck ? next.lateAfter : undefined);
    more = result.more;
    if (result.late?.length) {
      const late = recordHits(next, result.late);
      fresh.push(...late.fresh);
      next = late.watch;
    }
    if (recheck) {
      const tail = result.late?.at(-1);
      lateMore = Boolean(result.lateMore && tail && typeof result.indexAt === "number");
      // The index time stays put until every late match is in; otherwise the rest would be lost.
      if (lateMore) next = { ...next, lateAfter: { firstSeen: tail!.firstSeen, id: tail!.id, index: result.indexAt! } };
      else {
        next = { ...next, lateAfter: undefined };
        if (typeof result.indexAt === "number") next.indexAt = result.indexAt;
      }
    }
    const last = result.hits.at(-1);
    if (more && !last) throw new Error('Invalid watch page');
    const recorded = recordHits(next, result.hits);
    fresh.push(...recorded.fresh);
    next = { ...recorded.watch, cursor: last ? { firstSeen: last.firstSeen, id: last.id } : next.cursor };
    if (!more && !lateMore) break;
  }
  more ||= lateMore;
  if (more || next.unreadOverflow || fresh.length > 100) next = { ...next, unreadOverflow: true };
  return { watch: next, fresh, more, aliases };
}

/** `loaded` is whether the page is a Latest list that actually rendered. */
export function clearReadOnPage(watch: Watch, filters: FeedFilters, pageNow: number, loaded = true): Watch {
  if (!loaded || filters.forYou || watchQuery(filters) !== watch.query) return watch;
  const unread = watch.unread.filter(hit => Date.parse(hit.firstSeen) > pageNow);
  return { ...watch, unread, unreadOverflow: unread.length > 0 && watch.unreadOverflow };
}

export const WATCH_INTERVAL_MS = 5 * 60_000;
const DEFAULT_BACKOFF_MS = 60_000;
const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 600_000;

/** Thrown for HTTP 429 so the poller waits until `retryAt` instead of retrying or showing an error. */
export class RateLimitedError extends Error {
  retryAt: number;
  constructor(retryAt: number) {
    super('Watch check rate limited');
    this.retryAt = retryAt;
  }
}

/** Null for an ok response; a RateLimitedError (Retry-After honored, bounded) for 429; an Error otherwise. */
export function checkResponse(response: Response, now: number): Error | null {
  if (response.ok) return null;
  if (response.status !== 429) return new Error('Watch check unavailable');
  const header = response.headers.get('Retry-After')?.trim() ?? '';
  let wait = DEFAULT_BACKOFF_MS;
  if (/^\d+$/.test(header)) wait = Number(header) * 1000;
  else if (header && Number.isFinite(Date.parse(header))) wait = Date.parse(header) - now;
  return new RateLimitedError(now + Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, wait)));
}

export function watchRetryAt(error: unknown, now: number) {
  return Math.max(now + WATCH_INTERVAL_MS, error instanceof RateLimitedError ? error.retryAt : 0);
}
