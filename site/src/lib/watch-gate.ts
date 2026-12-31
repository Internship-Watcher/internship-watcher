const MINUTE = 60_000;

export const WATCH_ACTIVE_MS = 8 * MINUTE;
export const WATCH_HIDDEN_MS = 9 * MINUTE;

export function watchPollDelay(hidden: boolean, justShown: boolean) {
  return justShown ? 0 : hidden ? WATCH_HIDDEN_MS : WATCH_ACTIVE_MS;
}

export function watchNeedsCheck(checked: string | undefined, current: string | null, until = Infinity, now = Date.now()) {
  return !current || checked !== current || now >= until;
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
