// Browser-only persistence for the single saved search watch, scoped per account on this device.
import { feedHref, parseFilters, type FeedFilters } from "./feed.ts";
import { parseWatch, type Watch } from "./watch-state.ts";

const EVENT = "intrn-watch";
const PREFIX = "intrn:watch:v1:";

export function watchKey(account: string | null) {
  return PREFIX + (account ?? "anon");
}

/** Canonical internal feed href for a watch; posted window and For you are not part of a watch. */
export function watchQuery(filters: FeedFilters) {
  return feedHref({ ...filters, forYou: false, posted: "45d" });
}

export function normalizeQuery(query: string) {
  if (query !== "/" && !query.startsWith("/?")) return null;
  const filters = parseFilters(new URLSearchParams(query.slice(1)));
  return watchQuery(filters);
}

export function watchFilters(watch: Watch) {
  return parseFilters(new URLSearchParams(watch.query.slice(1)));
}

export function readRaw(account: string | null) {
  try { return localStorage.getItem(watchKey(account)); } catch { return null; }
}

export function readWatch(account: string | null) {
  return parseWatch(readRaw(account), normalizeQuery);
}

export function writeWatch(account: string | null, watch: Watch | null) {
  try {
    if (watch) localStorage.setItem(watchKey(account), JSON.stringify(watch));
    else localStorage.removeItem(watchKey(account));
  } catch { /* storage full or disabled: the watch simply does not persist */ }
  window.dispatchEvent(new Event(EVENT));
}

/** Removes everything this browser holds about one account's watch. */
export function clearWatch(account: string) {
  writeWatch(account, null);
  try {
    localStorage.removeItem(watchKey(account) + ":polled");
    localStorage.removeItem(watchKey(account) + ":companies");
  } catch { /* ignore */ }
}

export function companyRevision(account: string) {
  try { return localStorage.getItem(watchKey(account) + ":companies") ?? ""; } catch { return ""; }
}

export function markCompanyChange(account: string) {
  try { localStorage.setItem(watchKey(account) + ":companies", crypto.randomUUID()); } catch { /* Storage is optional. */ }
}

/** Notifies on changes from this tab (custom event) and other tabs (storage event). */
export function subscribeWatch(callback: () => void) {
  window.addEventListener(EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

/** Shared across tabs so several open feed tabs poll about every five minutes in total. */
export function lastPolled(account: string | null) {
  try { return Number(localStorage.getItem(watchKey(account) + ":polled")) || 0; } catch { return 0; }
}
export function markPolled(account: string | null, at: number) {
  try { localStorage.setItem(watchKey(account) + ":polled", String(at)); } catch { /* ignore */ }
}
