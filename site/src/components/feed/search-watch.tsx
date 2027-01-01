"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type FeedFilters } from "@/lib/feed";
import { cleanHits, parseWatch, recordHits, sameWatch, startWatch, WATCH_ID_BATCH_SIZE, type LateCursor, type Watch, type WatchHit, type WatchCursor } from "@/lib/watch-state";
import { checkResponse, checkWatchBatch, clearReadOnPage, RateLimitedError, watchRetryAt } from "@/lib/watch-poll";
import { companyRevision, lastPolled, markPolled, normalizeQuery, readRaw, readWatch, subscribeWatch, watchFilters, watchKey, watchQuery, writeWatch } from "@/lib/watch-store";

import { matchedWatchGeneration, parseWatchGeneration, knownGeneration, watchPollDelay, WATCH_ACTIVE_MS } from "@/lib/watch-gate";

const TIMEOUT = 20_000;

// Apply the same delay after failed checks, including on focus or reconnect.
let backoffUntil = 0;

type Permission = NotificationPermission | "unsupported";

/** The device-local watch for this account (null on the server and before hydration). */
export function useWatch(account: string | null) {
  const raw = useSyncExternalStore(subscribeWatch, () => readRaw(account), () => null);
  return useMemo(() => parseWatch(raw, normalizeQuery), [raw]);
}

export function stopWatch(account: string | null) {
  writeWatch(account, null);
}

function readPermission(): Permission {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

function watchUrl(query: string, since: number | null, account: string | null, known?: string | null, cursor?: WatchCursor | null, indexAt?: number, lateAfter?: LateCursor) {
  const params = new URLSearchParams(query.slice(1));
  if (params.has("top")) params.set("viewer", account ?? "");
  if (known) params.set("known", known);
  if (since !== null) params.set("since", String(since));
  if (cursor) { params.set("cursorFirstSeen", cursor.firstSeen); params.set("cursorId", cursor.id); }
  if (indexAt !== undefined) params.set("indexAt", String(indexAt));
  if (lateAfter) {
    params.set("lateFirstSeen", lateAfter.firstSeen);
    params.set("lateId", lateAfter.id);
    params.set("lateIndex", String(lateAfter.index));
  }
  return "/api/feed/watch?" + params;
}

async function fetchHits(url: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: "no-store", credentials: "same-origin", signal });
  const failure = checkResponse(response, Date.now());
  if (failure) throw failure;
  if (response.status === 204) return null;
  const body = await response.json() as { since?: unknown; now?: unknown; hits?: unknown; more?: unknown; tip?: unknown; late?: unknown; lateMore?: unknown; indexAt?: unknown; generation?: unknown; generationUntil?: unknown };
  const tip = cleanHits([body.tip])[0];
  return { generation: parseWatchGeneration(body.generation), generationUntil: typeof body.generationUntil === "number" ? body.generationUntil : Infinity, tip: tip ? { firstSeen: tip.firstSeen, id: tip.id } : null, now: typeof body.now === "number" ? body.now : NaN, since: typeof body.since === "number" ? body.since : NaN, hits: cleanHits(body.hits), more: body.more === true, late: cleanHits(body.late), lateMore: body.lateMore === true, indexAt: typeof body.indexAt === "number" ? body.indexAt : null };
}

async function resolveLegacyIds(ids: string[], signal: AbortSignal) {
  const aliases = new Map<string, string>();
  for (let i = 0; i < ids.length; i += WATCH_ID_BATCH_SIZE) {
    const response = await fetch("/api/feed/watch", {
      method: "POST", cache: "no-store", credentials: "same-origin", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ids.slice(i, i + WATCH_ID_BATCH_SIZE)),
    });
    const failure = checkResponse(response, Date.now());
    if (failure) throw failure;
    for (const [id, role] of await response.json() as [string, string][]) aliases.set(id, role);
  }
  return aliases;
}

/** One check. Hits are only recorded after a successful response for the still-current watch. */
async function check(account: string | null, minGap: number, signal: AbortSignal, onFresh: (watch: Watch, fresh: WatchHit[]) => void) {
  const watch = readWatch(account);
  if (!watch || Date.now() - lastPolled(account) < minGap) return "skip" as const;
  markPolled(account, Date.now());
  const companyAccount = account && watchFilters(watch).top ? account : null;
  const revision = companyAccount ? companyRevision(companyAccount) : undefined;
  // The server skips the search while this version is still current. Changed companies always need one.
  let known = (watch.companyRevision ?? "") === (revision ?? "") ? knownGeneration(watch.generation, watch.generationUntil) : null;
  let unchanged = false;
  const pages: (string | null)[] = [];
  let generationUntil = Infinity;
  const batch = await checkWatchBatch(watch, async (cursor, indexAt, lateAfter) => {
    const result = await fetchHits(watchUrl(watch.query, watch.startedAt, account, known, cursor, indexAt, lateAfter), signal);
    known = null;
    if (!result) {
      unchanged = true;
      return { hits: [], more: false };
    }
    pages.push(result.generation);
    generationUntil = Math.min(generationUntil, result.generationUntil);
    return result;
  }, ids => resolveLegacyIds(ids, signal));
  if (unchanged) return "ok" as const;
  // Re-read: another tab may have recorded these hits, or the watch may have been stopped or replaced.
  const latest = readWatch(account);
  if (signal.aborted || (companyAccount && companyRevision(companyAccount) !== revision) || !latest || !sameWatch(watch, latest) ||
      JSON.stringify(latest.cursor ?? null) !== JSON.stringify(watch.cursor ?? null) ||
      latest.indexAt !== watch.indexAt || JSON.stringify(latest.lateAfter) !== JSON.stringify(watch.lateAfter)) return "skip" as const;
  const recorded = recordHits(latest, batch.fresh, batch.aliases);
  const next = { ...recorded.watch, cursor: batch.watch.cursor, indexAt: batch.watch.indexAt, lateAfter: batch.watch.lateAfter, generation: matchedWatchGeneration(pages, batch.more), generationUntil, companyRevision: revision, unreadOverflow: recorded.watch.unreadOverflow || batch.more };
  writeWatch(account, next);
  if (recorded.fresh.length) onFresh(next, recorded.fresh);
  return "ok" as const;
}

/** Serialize checks across tabs when Web Locks exist; a held lock means another tab is checking. */
function lockedCheck(...args: Parameters<typeof check>) {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return check(...args);
  return locks.request(watchKey(args[0]) + ":lock", { ifAvailable: true },
    async (lock): Promise<"ok" | "skip"> => lock ? check(...args) : "skip");
}

function desktopAlert(watch: Watch, fresh: WatchHit[], open: () => void) {
  if (!watch.notify || readPermission() !== "granted") return;
  if (document.visibilityState === "visible" && document.hasFocus()) return; // the in-app banner is enough
  try {
    const title = watch.unreadOverflow ? "100+ new roles match your INTRN watch" : fresh.length === 1 ? "New role matches your INTRN watch" : `${fresh.length} new roles match your INTRN watch`;
    const body = watch.unreadOverflow ? "Open the feed to see matching roles." : fresh.slice(0, 3).map(hit => `${hit.company} — ${hit.title}`).join("\n");
    const note = new Notification(title, { body, tag: "intrn-watch" });
    note.onclick = () => { window.focus(); note.close(); open(); };
  } catch { /* e.g. browsers that only allow service-worker notifications */ }
}

/**
 * "Watch search" toggle for Latest, the new-matches banner, and the poller. Polling runs only while a
 * feed tab is open; nothing is checked or shown until the person starts a watch.
 */
export function SearchWatch({ account, viewerSignal, filters, pageNow, showToggle, navigate }: {
  account: string | null;
  viewerSignal: AbortSignal;
  filters: FeedFilters;
  pageNow: number;
  showToggle: boolean;
  navigate: (next: FeedFilters, push: boolean) => void;
}) {
  const watch = useWatch(account);
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState(false);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const [permission, setPermission] = useState<Permission | null>(null);
  const query = watchQuery(filters);
  const current = watch?.query === query;
  const identity = watch ? `${watch.startedAt} ${watch.query}` : null;

  function openWatched() {
    const latest = readWatch(account);
    if (!latest) return;
    // The alerts clear once the watched list has loaded (see clearReadOnPage).
    navigate(watchFilters(latest), true);
  }
  const openRef = useRef(openWatched);
  useEffect(() => { openRef.current = openWatched; });

  // Pause overlapping work and reschedule around visibility and Retry-After.
  useEffect(() => {
    if (!identity) return;
    let stopped = false;
    let timer = 0;
    let inFlight = false;
    const schedule = (delay: number, force = false) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void run(force), Math.max(delay, backoffUntil - Date.now()));
    };
    const run = async (force = false) => {
      if (inFlight || stopped || viewerSignal.aborted) return;
      if (Date.now() < backoffUntil) return schedule(0, force);
      inFlight = true;
      try {
        const signal = AbortSignal.any([viewerSignal, cleanup.signal, AbortSignal.timeout(TIMEOUT)]);
        const result = await lockedCheck(account, force ? 0 : WATCH_ACTIVE_MS, signal,
          (next, fresh) => desktopAlert(next, fresh, () => openRef.current()));
        if (!stopped && result === "ok") setFailedFor(null);
      } catch (error) {
        if (!stopped && !viewerSignal.aborted) {
          backoffUntil = watchRetryAt(error, Date.now());
          if (!(error instanceof RateLimitedError)) setFailedFor(identity);
        }
      } finally {
        inFlight = false;
        if (!stopped && !viewerSignal.aborted) schedule(watchPollDelay(document.hidden, false));
      }
    };
    const cleanup = new AbortController();
    const visibilityChanged = () => {
      if (document.hidden) schedule(watchPollDelay(true, false));
      else schedule(watchPollDelay(false, true), true);
    };
    const wake = () => { if (!document.hidden) void run(); };
    void run();
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("online", wake);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      cleanup.abort();
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("online", wake);
    };
  }, [account, identity, viewerSignal]);

  // A freshly loaded watched page already lists matches first seen up to its server time.
  useEffect(() => {
    const latest = readWatch(account);
    if (!latest?.unread.length) return;
    const next = clearReadOnPage(latest, filters, pageNow, showToggle);
    if (next.unread.length !== latest.unread.length || next.unreadOverflow !== latest.unreadOverflow) writeWatch(account, next);
  }, [account, filters, pageNow, showToggle]);

  async function start() {
    if (starting) return;
    setStarting(true);
    setStartFailed(false);
    const revision = account && filters.top ? companyRevision(account) : undefined;
    try {
      const signal = AbortSignal.any([viewerSignal, AbortSignal.timeout(TIMEOUT)]);
      const first = await fetchHits(watchUrl(query, null, account), signal);
      signal.throwIfAborted();
      if (!first) throw new Error("Missing watch baseline");
      const { since, hits, more, tip, indexAt, generation, generationUntil } = first;
      if (!Number.isFinite(since) || since <= 0) throw new Error("Invalid watch baseline");
      // Desktop alerts carry over to a replacement watch only while the browser still allows them.
      // Read now: another tab may have turned them off while this was loading.
      const notify = Boolean(readWatch(account)?.notify) && readPermission() === "granted";
      markPolled(account, Date.now());
      const baseline = startWatch(query, since, hits, false, notify);
      const last = hits.at(-1);
      baseline.cursor = more && tip ? tip : last ? { firstSeen: last.firstSeen, id: last.id } : null;
      baseline.indexAt = indexAt;
      baseline.generation = generation ?? undefined;
      baseline.generationUntil = generationUntil;
      baseline.companyRevision = revision;
      writeWatch(account, baseline);
    } catch {
      setStartFailed(true);
    } finally {
      setStarting(false);
    }
  }

  async function toggleDesktop() {
    const before = readWatch(account);
    if (!before) return;
    if (before.notify) {
      writeWatch(account, { ...before, notify: false });
      return;
    }
    let next = readPermission();
    if (next === "default") {
      try { next = await Notification.requestPermission(); } catch { next = readPermission(); }
    }
    setPermission(next);
    const latest = readWatch(account);
    if (next === "granted" && latest && sameWatch(before, latest)) writeWatch(account, { ...latest, notify: true });
  }

  function dismiss() {
    const latest = readWatch(account);
    if (latest) writeWatch(account, { ...latest, unread: [], unreadOverflow: false });
  }

  const perm = watch ? permission ?? readPermission() : null;
  const alertsOn = Boolean(watch?.notify) && perm === "granted";
  const unread = watch?.unread ?? [];
  return <>
    {showToggle && <div className="watch-row">
      <button type="button" className="chip" aria-pressed={current} disabled={starting}
        title={current ? "Stop watching this search" : "Alert me in this tab when new roles match these filters"}
        onClick={() => current ? stopWatch(account) : void start()}>
        {starting ? "Starting watch…" : current ? "Watching search" : watch ? "Watch this search instead" : "Watch search"}
      </button>
      {current && (perm === "unsupported" ? <span className="muted">Desktop alerts aren’t supported in this browser.</span>
        : perm === "denied" ? <span className="muted">Desktop alerts are blocked in browser settings.</span>
        : <button type="button" className="link-btn" aria-pressed={alertsOn} onClick={() => void toggleDesktop()}>
          {alertsOn ? "Desktop alerts on" : "Enable desktop alerts"}</button>)}
      {current && <span className="muted">Keep this tab open. It checks for new roles about every 8 minutes{alertsOn ? ", and alerts you when you’re in another tab" : ""}.</span>}
      {!current && !starting && <span className="muted">New roles come in about every 10 minutes. Refresh to see the latest.</span>}
      {startFailed && <span className="watch-error" role="alert">Couldn’t start the watch. Try again.</span>}
      {current && failedFor === identity && <span className="watch-error" role="status">Couldn’t check for new roles. Retrying.</span>}
    </div>}
    {unread.length > 0 && <div className="watch-banner" role="status">
      <span className="watch-banner-text">
        <strong>{watch?.unreadOverflow ? "100+ new roles match" : `${unread.length} new ${unread.length === 1 ? "role matches" : "roles match"}`}</strong> your watched search
        {!watch?.unreadOverflow && <span className="watch-preview">{unread[0].company} — {unread[0].title}{unread.length > 1 ? ` and ${unread.length - 1} more` : ""}</span>}
      </span>
      <button type="button" className="btn btn-primary" onClick={openWatched}>Show</button>
      <button type="button" className="link-btn" aria-label="Dismiss new match alert" onClick={dismiss}>Dismiss</button>
    </div>}
  </>;
}
