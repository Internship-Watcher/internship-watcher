export type Cursor = { id: string; firstSeen: string };

// Use the database's existing timestamp-descending, ID-ascending order. If a
// listing has disappeared during refresh, resume with the next older listing.
export function pageWindow<T extends { id: string; first_seen: string }>(results: T[], size: number, after?: Cursor) {
  let start = 0;
  if (after) {
    const found = results.findIndex(row => row.id === after.id);
    start = found >= 0 ? found + 1 : results.findIndex(row =>
      row.first_seen < after.firstSeen || (row.first_seen === after.firstSeen && row.id > after.id));
    if (start < 0) start = results.length;
  }
  return { items: results.slice(start, start + size), hasMore: results.length > start + size };
}

// Freeze the order of roles at the first page. With a date cursor, closing a
// role's oldest opening can move the role ahead of a cursor it never crossed.
export function pageRoleIds(results: { roleId: string }[], size: number) {
  return results.slice(size).map(row => row.roleId);
}

export function resolveRolePage<T extends { roleId: string }>(results: T[], ids: string[]) {
  const byId = new Map(results.map(row => [row.roleId, row]));
  return [...new Set(ids)].flatMap(id => byId.get(id) ?? []);
}
