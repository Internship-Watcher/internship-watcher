const MINUTE = 60_000;

export const WATCH_ACTIVE_MS = 8 * MINUTE;
const WATCH_HIDDEN_MS = 9 * MINUTE;

export function watchPollDelay(hidden: boolean, justShown: boolean) {
  return justShown ? 0 : hidden ? WATCH_HIDDEN_MS : WATCH_ACTIVE_MS;
}

/** The version a check can skip if it is still current, or null when the search must run anyway. */
export function knownGeneration(checked: string | undefined, until = Infinity, now = Date.now()) {
  return checked && now < until ? checked : null;
}

export function matchedWatchGeneration(pages: (string | null)[], more: boolean) {
  const first = pages[0];
  return !more && first && pages.every(generation => generation === first) ? first : undefined;
}

export function watchGeneration(feed?: number, posting?: { snapshot: number; signals: number } | null) {
  return feed === undefined || !posting ? null : `${feed}:${posting.snapshot}:${posting.signals}`;
}

export function parseWatchGeneration(raw: unknown) {
  return typeof raw === "string" && /^\d{1,16}:\d{1,16}:\d{1,16}$/.test(raw) ? raw : null;
}
