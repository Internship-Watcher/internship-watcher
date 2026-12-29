export type Cursor = { id: string; firstSeen: string };

// Use the database's existing timestamp-descending, ID-ascending order. If a
// listing has disappeared during refresh, resume with the next older listing.
export function pageWindow<T extends { id: string; first_seen: string; openings?: readonly { id: string }[] }>(
  results: T[], size: number, after?: Cursor,
) {
  let start = 0;
  if (after) {
    const found = results.findIndex(row => row.id === after.id || row.openings?.some(opening => opening.id === after.id));
    start = found >= 0 ? found + 1 : results.findIndex(row =>
      row.first_seen < after.firstSeen || (row.first_seen === after.firstSeen && row.id > after.id));
    if (start < 0) start = results.length;
  }
  return { items: results.slice(start, start + size), hasMore: results.length > start + size };
}

export type ShownRoles = { shown: string[]; before: number };

// Pages of roles go by what the reader already has, not by a date cursor: when a role's
// oldest opening closes, its date can move it ahead of a cursor it never crossed.
export function nextRoles<T extends { roleId: string; firstSeenMs: number }>(results: T[], shown: string[], before: number, size: number) {
  const seen = new Set(shown);
  const unseen = results.filter(role => role.firstSeenMs <= before && !seen.has(role.roleId));
  return { items: unseen.slice(0, size), hasMore: unseen.length > size };
}
