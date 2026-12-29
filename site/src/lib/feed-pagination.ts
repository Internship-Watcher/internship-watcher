import type { RoleGroup } from "./feed-groups.ts";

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

export const MAX_SHOWN_ROLES = 10_000;
export const ROLE_CURSOR_OPENING_LIMIT = 512;
export type RoleCursor = Cursor & { roleId: string };
export type RolePageRequest = { before: number } & ({ shown: string[] } | { cursor: RoleCursor });

// Pages of roles go by what the reader already has, not by a date cursor: when a role's
// oldest opening closes, its date can move it ahead of a cursor it never crossed.
export function nextRoles<T extends { roleId: string; firstSeenMs: number }>(results: T[], shown: string[], before: number, size: number) {
  const seen = new Set(shown);
  const unseen = results.filter(role => role.firstSeenMs <= before && !seen.has(role.roleId));
  return { items: unseen.slice(0, size), hasMore: unseen.length > size };
}

function oldestOpeningKey(role: RoleGroup) {
  return role.openings.at(-1)!.id.slice(0, ROLE_CURSOR_OPENING_LIMIT);
}

export function pageRoles(jobs: RoleGroup[], request: RolePageRequest, size: number) {
  let page: { items: RoleGroup[]; hasMore: boolean };
  if ("shown" in request) {
    page = nextRoles(jobs, request.shown, request.before, size);
  } else {
    const after = request.cursor;
    // Follow the existing order while the anchor is present. If it moved or
    // closed, compare against its former timestamp and oldest opening key.
    const anchor = jobs.findIndex(role => role.roleId === after.roleId && role.firstSeenMs <= request.before &&
      role.first_seen === after.firstSeen && oldestOpeningKey(role) === after.id);
    if (anchor >= 0) {
      page = { items: jobs.slice(anchor + 1, anchor + 1 + size), hasMore: jobs.length > anchor + 1 + size };
    } else {
      const remaining = jobs.filter(role => role.firstSeenMs <= request.before && role.roleId !== after.roleId &&
        (role.first_seen < after.firstSeen || (role.first_seen === after.firstSeen && oldestOpeningKey(role) > after.id)));
      page = { items: remaining.slice(0, size), hasMore: remaining.length > size };
    }
  }
  const last = page.items.at(-1);
  const useCursor = "cursor" in request || request.shown.length + page.items.length >= MAX_SHOWN_ROLES;
  const cursor = page.hasMore && useCursor && last
    ? { roleId: last.roleId, firstSeen: last.first_seen, id: oldestOpeningKey(last) } : null;
  return { ...page, cursor };
}
