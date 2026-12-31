import type { Level } from "./classify";

const INTERNSHIP_VISIT = ["intrn_lv", "intrn_lv_s"] as const;
const NEW_GRAD_VISIT = ["intrn_lv_new", "intrn_lv_new_s"] as const;
export const FEED_VISIT_COOKIES = [...INTERNSHIP_VISIT, ...NEW_GRAD_VISIT];

export function visitCookieNames(level: Level) {
  return level === "new" ? NEW_GRAD_VISIT : INTERNSHIP_VISIT;
}

export function lastFeedVisit(level: Level, cookies: { get(name: string): { value: string } | undefined }) {
  const [lastVisit, baseline] = visitCookieNames(level);
  const value = Number((cookies.get(baseline) ?? cookies.get(lastVisit))?.value);
  return Number.isFinite(value) && value > 0 && value <= Date.now() ? value : null;
}
