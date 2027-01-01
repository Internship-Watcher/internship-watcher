import type { FeedFilters } from "./feed.ts";
import { watchQuery } from "./watch-store.ts";

// An open page checks for new roles only when someone comes back to it, to stay inside the hosting plan.
const CHECK_MS = 10 * 60_000;

export type NewRoles = { count: number; more: boolean };

export function newRolesDue(last: number, now: number) {
  return now - last >= CHECK_MS;
}

/** Roles that match the page's filters and arrived after its feed was built. Null when there is nothing to ask. */
export function newRolesUrl(filters: FeedFilters, builtAt: number | null, account: string | null) {
  if (filters.forYou || builtAt === null) return null;
  const params = new URLSearchParams(watchQuery(filters).slice(2));
  params.set("since", String(builtAt));
  if (filters.top) params.set("viewer", account ?? "");
  return "/api/feed/watch?" + params;
}

export function countNewRoles(body: unknown): NewRoles | null {
  const { hits, more } = (body ?? {}) as { hits?: unknown; more?: unknown };
  return Array.isArray(hits) && hits.length ? { count: hits.length, more: more === true } : null;
}
