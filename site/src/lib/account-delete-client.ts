// Browser side of account deletion. The server side is account-delete.ts.
import { FEED_VISIT_COOKIES } from "./feed-visit.ts";
import { clearWatch } from "./watch-store.ts";

const VISIT_COOKIES = [...FEED_VISIT_COOKIES, "intrn_tz"];
// The statuses POST /api/account/delete sends when it has not deleted anything.
// 502 isn't one: the delete call may have failed after Supabase acted on it.
const NOTHING_REMOVED = new Set([400, 403, 413, 503]);

/** `status` is null when no response arrived. */
export function deleteFailureMessage(status: number | null) {
  if (status === 401 || status === 409) return "Your signed-in account changed. Refresh and try again.";
  if (status === 429) return "Too many tries. Please try again in a minute.";
  if (status !== null && NOTHING_REMOVED.has(status)) {
    return "We couldn’t delete your account. Nothing was removed. Please try again.";
  }
  return "We couldn’t confirm whether your account was deleted. Refresh the page to check.";
}

export function clearAccountBrowserData(userId: string) {
  clearWatch(userId);
  for (const name of VISIT_COOKIES) document.cookie = `${name}=; path=/; max-age=0; samesite=lax`;
}
