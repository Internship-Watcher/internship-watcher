export const STALE_MS = 30 * 60_000;

/** Text for a small notice when the feed shown was last refreshed a while ago (e.g. upstream outage). */
export function staleNotice(updatedAt: number | null, now: number): string | null {
  if (updatedAt === null || !Number.isFinite(updatedAt) || now - updatedAt < STALE_MS) return null;
  const minutes = Math.floor((now - updatedAt) / 60_000);
  const age = minutes < 120 ? `${minutes} minutes` : minutes < 2880 ? `${Math.floor(minutes / 60)} hours` : `${Math.floor(minutes / 1440)} days`;
  return `Showing the last loaded results from ${age} ago. New postings may be delayed.`;
}
