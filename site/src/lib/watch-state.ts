import { parseWatchGeneration } from "./watch-gate.ts";

// Pure state for the opt-in saved search watch. No I/O: storage and polling live in the client component.

export type WatchCursor = { firstSeen: string; id: string };

export type WatchHit = { id: string; firstSeen: string; company: string; title: string };
/** How far a recheck of late matches got, and the posting index it was reading. */
export type LateCursor = WatchCursor & { index: number };

/** One watch per account on this device. `query` is an internal feed href ("/" or "/?..."). */
export type Watch = {
  query: string;
  startedAt: number;
  seen: string[];
  unread: WatchHit[];
  notify: boolean;
  cursor?: WatchCursor | null;
  unreadOverflow?: boolean;
  /** `updated` of the posting index the watch last checked against (pay and sponsorship filters). */
  indexAt?: number | null;
  lateAfter?: LateCursor;
  generation?: string;
  generationUntil?: number;
  companyRevision?: string;
};

const UNREAD_LIMIT = 100;
export const WATCH_ID_BATCH_SIZE = 500;

// Source opening IDs from v1.1.0 are namespaced. Grouped role IDs are base64url.
export function isLegacyWatchId(id: string) {
  return id.includes(":");
}

export function legacyWatchIds(watch: Watch) {
  const ids = watch.cursor ? [...watch.seen, watch.cursor.id] : watch.seen;
  return [...new Set([...ids, ...watch.unread.map(hit => hit.id)].filter(isLegacyWatchId))];
}

function translateWatch(watch: Watch, aliases?: ReadonlyMap<string, string>): Watch {
  if (!aliases?.size || !legacyWatchIds(watch).some(id => aliases.has(id))) return watch;
  const translate = (id: string) => aliases.get(id) ?? id;
  const unread = new Map<string, WatchHit>();
  for (const hit of watch.unread) {
    const id = translate(hit.id);
    if (!unread.has(id)) unread.set(id, id === hit.id ? hit : { ...hit, id });
  }
  return {
    ...watch,
    seen: [...new Set(watch.seen.map(translate))],
    unread: [...unread.values()],
    cursor: watch.cursor && { ...watch.cursor, id: translate(watch.cursor.id) },
  };
}

/** Distinct, unseen hits first seen strictly after `startedAt` (unix ms), in input order. */
export function freshMatches(hits: WatchHit[], startedAt: number, seen: readonly string[]): WatchHit[] {
  const skip = new Set(seen);
  const fresh: WatchHit[] = [];
  for (const hit of hits) {
    if (!hit || typeof hit.id !== "string" || !hit.id || skip.has(hit.id) || typeof hit.firstSeen !== "string") continue;
    const at = Date.parse(hit.firstSeen);
    if (!Number.isFinite(at) || !(at > startedAt)) continue;
    skip.add(hit.id);
    fresh.push(hit);
  }
  return fresh;
}

function text(value: unknown, max: number) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null;
}

/** Keep only well-formed hits with display fields reduced to bounded plain text. */
export function cleanHits(raw: unknown): WatchHit[] {
  if (!Array.isArray(raw)) return [];
  const hits: WatchHit[] = [];
  for (const item of raw.slice(0, 200)) {
    const value = item as Record<string, unknown> | null;
    const id = text(value?.id, 512);
    const firstSeen = text(value?.firstSeen, 64);
    if (!id || !firstSeen || !Number.isFinite(Date.parse(firstSeen))) continue;
    hits.push({ id, firstSeen, company: text(value?.company, 120) ?? "", title: text(value?.title, 200) ?? "" });
  }
  return hits;
}

/** Validates a stored value; `normalize` maps the query to a canonical internal href or null. */
export function parseWatch(raw: string | null, normalize: (query: string) => string | null): Watch | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const query = typeof value.query === "string" ? normalize(value.query) : null;
    const startedAt = value.startedAt;
    if (!query || typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return null;
    const seen = Array.isArray(value.seen) ? value.seen.filter((id): id is string => typeof id === "string") : [];
    const cursorValue = value.cursor as Record<string, unknown> | null;
    const cursor = cursorValue && typeof cursorValue.id === "string" && cursorValue.id.length <= 512 && typeof cursorValue.firstSeen === "string" && Number.isFinite(Date.parse(cursorValue.firstSeen)) ? { id: cursorValue.id, firstSeen: cursorValue.firstSeen } : null;
    const late = value.lateAfter as Record<string, unknown> | null | undefined;
    const lateAfter = late && typeof late.id === "string" && late.id.length <= 512 && typeof late.firstSeen === "string" && Number.isFinite(Date.parse(late.firstSeen))
      && typeof late.index === "number" && Number.isSafeInteger(late.index) ? { lateAfter: { id: late.id, firstSeen: late.firstSeen, index: late.index } } : {};
    const generation = parseWatchGeneration(value.generation);
    const generationUntil = Number.isSafeInteger(value.generationUntil) ? value.generationUntil as number : undefined;
    const companyRevision = typeof value.companyRevision === "string" ? value.companyRevision.slice(0, 64) : undefined;
    return { ...lateAfter, ...(generation ? { generation, generationUntil } : {}), ...(companyRevision ? { companyRevision } : {}), query, startedAt, seen, unread: cleanHits(value.unread).slice(0, UNREAD_LIMIT), notify: value.notify === true, cursor, unreadOverflow: value.unreadOverflow === true, indexAt: typeof value.indexAt === "number" && Number.isFinite(value.indexAt) ? value.indexAt : null };
  } catch {
    return null;
  }
}

// Keep seen role IDs for the life of the watch. If an older opening closes,
// the same role can cross the watch cursor again with a newer timestamp.
export function recordHits(watch: Watch, hits: WatchHit[], aliases?: ReadonlyMap<string, string>): { watch: Watch; fresh: WatchHit[] } {
  watch = translateWatch(watch, aliases);
  const fresh = freshMatches(hits, watch.startedAt, watch.seen);
  if (!fresh.length) return { watch, fresh };
  const unreadIds = new Set(fresh.map(hit => hit.id));
  return {
    fresh,
    watch: {
      ...watch,
      seen: [...watch.seen, ...fresh.map(hit => hit.id)],
      unread: [...fresh, ...watch.unread.filter(hit => !unreadIds.has(hit.id))].slice(0, UNREAD_LIMIT),
      unreadOverflow: watch.unreadOverflow || fresh.length + watch.unread.filter(hit => !unreadIds.has(hit.id)).length > UNREAD_LIMIT,
    },
  };
}

/**
 * Creates a watch from the server baseline. Everything already matching is marked seen, so nothing
 * historical alerts. If the baseline was truncated, start at its oldest timestamp so older jobs stay quiet.
 */
export function startWatch(query: string, since: number, baseline: WatchHit[], more: boolean, notify: boolean): Watch {
  const oldest = baseline.length ? Date.parse(baseline[baseline.length - 1].firstSeen) : NaN;
  const startedAt = more && Number.isFinite(oldest) ? Math.max(since, oldest) : since;
  return { query, startedAt, seen: baseline.map(hit => hit.id), unread: [], notify };
}

export function sameWatch(a: Watch | null, b: Watch | null) {
  return Boolean(a && b && a.query === b.query && a.startedAt === b.startedAt);
}
