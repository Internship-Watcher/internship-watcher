"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import Link from "@/components/app-link";
import { useRouter } from "next/navigation";
import { DEFAULT_FILTERS, feedHref, hasActiveFilters, parseFilters, parseSearch, searchTerms, type FeedFilters } from "@/lib/feed";
import type { FeedPage } from "@/lib/feed-server";
import { setDismissed } from "@/lib/dismissals";
import { loadClient } from "@/lib/supabase/lazy-client";
import { Digest } from "./digest";
import { FeedControls } from "./feed-controls";
import { FeedList } from "./feed-list";
import { staleNotice } from "@/lib/stale-notice";
import { NewGradSoon } from "./new-grad-soon";
import { NewRoles } from "./new-roles";
import { PostingCoverage } from "./posting-coverage";
import { RecommendationHeader, ViewSwitch } from "./recommendation-view";
import { SearchWatch } from "./search-watch";
import { VisitTracker } from "./visit-tracker";

function SearchSummary({ filters, count, clear }: { filters: FeedFilters; count: number | null; clear: () => void }) {
  const { tokens, term } = parseSearch(filters.q);
  const expansions = searchTerms(tokens).flatMap(({ token, titles, city }) => {
    if (city) return [`${token.toUpperCase()} → ${city}`];
    if (titles.length) return [`${token.toUpperCase()} includes ${titles.join(" and ")}`];
    return [];
  });
  if (term && filters.level !== "new") expansions.push(filters.term && term !== filters.term ? `Term filter overrides ${term}` : term);
  return <div className="search-summary">
    <span role="status">{count === null ? "Searching" : `${count.toLocaleString("en-US")} ${count === 1 ? "result" : "results"} for`} “{filters.q}”</span>
    {expansions.length > 0 && <span>{expansions.join(" · ")}</span>}
    <button type="button" className="link-btn" onClick={clear}>Clear search</button>
  </div>;
}

export function FeedBrowser({ initial, tz, openSearch }: { initial: FeedPage; tz: string; openSearch: boolean }) {
  const router = useRouter();
  const [page, setPage] = useState(initial);
  const [timeZone, setTimeZone] = useState(tz);
  const [requested, setRequested] = useState<FeedFilters | null>(null);
  const [failed, setFailed] = useState<FeedFilters | null>(null);
  const [viewerChanged, setViewerChanged] = useState(false);
  const [watchViewer] = useState(() => new AbortController());
  const active = useRef<AbortController | null>(null);
  const filters = requested ?? page.filters;
  const pending = Boolean(requested);

  // Keep controls interactive and commit only the newest request. The server
  // returns the same small, viewer-specific payload used for the first render.
  const navigate = useCallback(async (next: FeedFilters, push: boolean) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setRequested(next);
    setFailed(null);
    try {
      const href = feedHref(next);
      const response = await fetch("/api/feed" + href.slice(1), {
        signal: controller.signal, cache: "no-store",
      });
      if (!response.ok) throw new Error("Feed unavailable");
      const result: FeedPage = await response.json();
      if (controller.signal.aborted) return;
      if (result.userId !== page.userId) {
        watchViewer.abort();
        setViewerChanged(true);
        router.refresh();
        return;
      }
      if (push && href !== location.pathname + location.search) history.pushState(null, "", href);
      setPage(result);
    } catch {
      if (!controller.signal.aborted) setFailed(next);
    } finally {
      if (!controller.signal.aborted) setRequested(null);
    }
  }, [page.userId, router, watchViewer]);

  useEffect(() => {
    function restore() {
      if (location.pathname === "/") void navigate(parseFilters(new URLSearchParams(location.search)), false);
    }
    window.addEventListener("popstate", restore);
    return () => {
      window.removeEventListener("popstate", restore);
      active.current?.abort();
    };
  }, [navigate]);

  useEffect(() => {
    // Signed out, the next request notices a sign-in from another tab.
    if (!page.userId) return;
    let stop: (() => void) | null = null, left = false;
    loadClient().then(({ auth }) => {
      if (left) return;
      const { data: { subscription } } = auth.onAuthStateChange((event, session) => {
        // The server already checked the session this page loaded with. Reacting to it here
        // could refresh forever when the browser still holds a session the server rejects.
        if (event === "INITIAL_SESSION") return;
        if ((session?.user.id ?? null) === page.userId) return;
        active.current?.abort();
        watchViewer.abort();
        setViewerChanged(true);
        router.refresh();
      });
      stop = () => subscription.unsubscribe();
    }).catch(error => console.error("Failed to follow the signed-in account", error));
    return () => { left = true; stop?.(); };
  }, [page.userId, router, watchViewer]);

  function change(patch: Partial<FeedFilters>) {
    void navigate({ ...filters, ...patch }, true);
  }

  // Same-feed links keep native hrefs for modifier clicks, copying and new tabs.
  function follow(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey) return;
    const link = (event.target as Element).closest("a");
    if (!link || link.target || link.hasAttribute("download") || link.origin !== location.origin || link.pathname !== "/" || link.hash) return;
    event.preventDefault();
    void navigate(parseFilters(new URL(link.href).searchParams), true);
  }

  const { counts, coverage, topCompanies, userId, rows, digest, now, lastVisit, state } = page;
  const [undo, setUndo] = useState<{ user: string; key: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  async function dismiss(key: string, hide = true) {
    if (!userId || pending || saving) return;
    const request = active.current;
    setSaving(true);
    setSaveFailed(false);
    try {
      await setDismissed(await loadClient(), userId, key, hide);
      setUndo(hide ? { user: userId, key } : null);
      if (request === active.current) await navigate(page.filters, false);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }
  const current = page.filters;
  const loginHref = "/login?next=" + encodeURIComponent(feedHref(current));
  const soon = current.level === "new" && counts.new === null;
  const total = counts[current.level];
  const noCompanies = Boolean(userId) && !topCompanies.length;
  const showControls = soon || (state !== "signed-out" && state !== "setup");
  const stale = staleNotice(page.updatedAt ?? null, now);
  const missingIndex = (current.pay || current.sponsor) && !coverage;
  if (viewerChanged) return <p role="status">Your signed-in account changed. Refreshing… <a href={feedHref(filters)}>Reload the feed</a></p>;
  return <div onClickCapture={follow}>
    <ViewSwitch filters={filters} />
    {showControls && <FeedControls filters={filters} bs={counts.bs} newGrad={counts.new}
      indexed={Boolean(coverage)} signedIn={Boolean(userId)} openSearch={openSearch} change={change} pending={pending} />}
    {!showControls && pending && <span className="muted" role="status"> Updating results…</span>}
    {failed && <p className="notice error" role="alert">Couldn’t update results. <button className="link-btn" onClick={() => navigate(failed, true)}>Try again</button></p>}
    <SearchWatch account={userId} viewerSignal={watchViewer.signal} filters={current} pageNow={now} navigate={(next, push) => void navigate(next, push)}
      showToggle={showControls && state === "latest" && !soon && !missingIndex} />
    {state === "latest" && !soon && !missingIndex && <NewRoles key={now} account={userId} filters={current} builtAt={page.updatedAt ?? null}
      show={() => { window.scrollTo({ top: 0 }); void navigate(current, false); }} />}
    {current.level === "new" && !soon && <p className="watch-row muted">Discord and phone alerts cover internships only.</p>}
    {showControls && !soon && current.q && !missingIndex && <SearchSummary filters={current}
      count={current.forYou ? rows.length : total} clear={() => change({ q: "" })} />}
    {stale && <p className="notice" role="status">{stale}</p>}
    {coverage && !soon && <PostingCoverage filters={current} checked={coverage.checked} total={coverage.total} />}
    <div className="feed-layout" aria-busy={pending}>
      {digest && !soon && <Digest noCompanies={noCompanies} entries={digest.companies} total={digest.total} filters={current} signedIn={Boolean(userId)} sinceVisit={Boolean(lastVisit)} loginHref={loginHref} />}
      <div className="results">
        {soon ? <NewGradSoon filters={current} /> : showControls && missingIndex ? <section className="panel feed-empty" role="alert"><h2>Posting filters are unavailable</h2>
          <a className="btn btn-primary" href={feedHref(current, { pay: false, sponsor: "" })}>Remove posting filters</a></section>
          : state !== "latest" ? <RecommendationHeader filters={current} state={state} count={rows.length} topOnly={page.topOnly} />
          : !rows.length && (current.top && noCompanies ? <section className="panel feed-empty"><h2>You haven’t added any companies yet</h2>
            <p>Star a company in the feed, or add the ones you’re targeting in Settings.</p>
            <div className="feed-alternatives"><Link className="btn btn-primary" href="/settings#companies">Add companies</Link>
              <a className="btn" href={feedHref(current, { top: false })}>Show all companies</a></div></section>
          : <section className="panel feed-empty"><h2>No roles match these filters</h2>
            <p>{page.alternatives.length ? "Change one filter and keep the rest of your search." : "Try a different search or remove a filter."}</p>
            <div className="feed-alternatives">
              {page.alternatives.map(({ href, label, count }) => <a className="btn" key={href} href={href}>
                {label} ({count.toLocaleString("en-US")})
              </a>)}
              {hasActiveFilters(current) && <a className="btn" href={feedHref(DEFAULT_FILTERS, { level: current.level })}>Clear filters</a>}
            </div></section>)}
        {current.forYou && saveFailed && <p role="alert">Couldn’t update recommendations. Please try again.</p>}
        {current.forYou && undo && undo.user === userId && <p role="status">Hidden from For you. {" "}
          <button className="link-btn" disabled={saving || pending} onClick={() => dismiss(undo.key, false)}>Undo</button></p>}
        {!soon && rows.length > 0 && <FeedList key={now} onDismiss={dismiss} dismissBusy={saving || pending} initialRows={rows} initialHasMore={page.hasMore}
          filters={current} total={total} userId={userId} topCompanies={topCompanies}
          now={now} tz={timeZone} lastVisit={lastVisit} newCount={counts.newSince} loginHref={loginHref} />}
      </div>
    </div>
    {!current.forYou && !soon && <VisitTracker level={current.level} onTimeZone={setTimeZone} />}
  </div>;
}
