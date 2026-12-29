"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { sinceLabel, timeGroup, type TimeGroup } from "@/lib/classify";
import { DEFAULT_FILTERS, feedHref, type FeedFilters, type FeedRow } from "@/lib/feed";
import type { RoleCursor } from "@/lib/feed-pagination";
import { companyKey } from "@/lib/listing-text";
import { JobRow } from "./job-row";

type Props = {
  onDismiss?: (key: string) => void; dismissBusy?: boolean;
  initialRows: FeedRow[]; filters: FeedFilters; initialHasMore: boolean; total: number | null; userId: string | null; topCompanies: string[];
  now: number; tz: string; lastVisit: number | null; newCount: number | null; loginHref: string;
};

type Section = { label: TimeGroup; rows: FeedRow[]; split: number | null };

function likeEscape(value: string) { return value.replace(/[\\%_]/g, "\\$&"); }

export function FeedList({ onDismiss, dismissBusy, initialRows, initialHasMore, filters, total, userId, topCompanies, now, tz, lastVisit, newCount, loginHref }: Props) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rows, setRows] = useState(initialRows);
  const [top, setTop] = useState(() => new Set(topCompanies.map(companyKey)));
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [cursor, setCursor] = useState<RoleCursor | null>(null);

  // The divider sits after the last row that is newer than the last visit, once older rows are loaded below it.
  const lastNew = lastVisit ? rows.findLastIndex((row) => new Date(row.firstSeen).getTime() > lastVisit) : -1;
  const dividerAt = lastNew >= 0 && lastNew < rows.length - 1 ? lastNew : null;

  const sections = useMemo(() => {
    const out: Section[] = [];
    rows.forEach((row, index) => {
      const label = timeGroup(row.firstSeen, now, tz);
      let section = out[out.length - 1];
      if (!section || section.label !== label) { section = { label, rows: [], split: null }; out.push(section); }
      section.rows.push(row);
      if (index === dividerAt) section.split = section.rows.length;
    });
    return out;
  }, [rows, now, tz, dividerAt]);

  async function loadMore() {
    setLoading(true); setLoadError("");
    try {
      const url = new URL(feedHref(filters), window.location.origin);
      url.pathname = "/api/feed";
      const response = await fetch(url, {
        method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cursor ? { cursor, before: now } : { shown: rows.map(row => row.roleId), before: now }),
      });
      if (!response.ok) throw new Error("Feed unavailable");
      const result: { rows: FeedRow[]; hasMore: boolean; cursor: RoleCursor | null } = await response.json();
      setHasMore(result.hasMore);
      setCursor(result.cursor);
      setRows(current => {
        if (!cursor) return [...current, ...result.rows];
        const shown = new Set(current.map(row => row.roleId));
        return [...current, ...result.rows.filter(row => !shown.has(row.roleId))];
      });
    } catch {
      setLoadError("Couldn’t load more roles. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function toggleStar(company: string) {
    if (!userId) return;
    const key = companyKey(company);
    const wasTop = top.has(key);
    const flip = (on: boolean) => setTop((current) => { const next = new Set(current); if (on) next.add(key); else next.delete(key); return next; });
    flip(!wasTop); setError("");
    const supabase = createClient();
    let failed = false;
    if (wasTop) {
      // Defaults are stored in mixed case ("tesla", "Tesla"), and the list view compares exactly, so hide every spelling.
      const defaults = await supabase.from("default_top_companies").select("name").ilike("name", likeEscape(company));
      if (defaults.error) { console.error(defaults.error); flip(wasTop); setError("Couldn’t update your companies. Try again."); return; }
      const names = [...new Set([company, ...topCompanies.filter((name) => companyKey(name) === key), ...(defaults.data ?? []).map((row) => row.name)])];
      const result = await supabase.from("user_top_company_overrides").upsert(names.map((name) => ({ user_id: userId, company: name, action: "remove" as const })), { onConflict: "user_id,company" });
      failed = Boolean(result.error);
    } else {
      const cleared = await supabase.from("user_top_company_overrides").delete().eq("user_id", userId).eq("action", "remove").ilike("company", likeEscape(company));
      if (cleared.error) { console.error(cleared.error); flip(wasTop); setError("Couldn’t update your companies. Try again."); return; }
      const result = await supabase.from("user_top_company_overrides").upsert({ user_id: userId, company, action: "add" }, { onConflict: "user_id,company" });
      failed = Boolean(result.error);
    }
    if (failed) { flip(wasTop); setError("Couldn’t update your companies. Try again."); }
  }

  const selectedIndex = rows.findIndex(row => row.roleId === selectedId);
  const rowProps = (row: FeedRow) => ({
    onDismiss, dismissBusy,
    onOpen: () => setSelectedId(row.roleId),
    navigation: selectedId === row.roleId ? {
      position: selectedIndex + 1, count: rows.length,
      previous: selectedIndex > 0 ? () => setSelectedId(rows[selectedIndex - 1].roleId) : undefined,
      next: selectedIndex + 1 < rows.length ? () => setSelectedId(rows[selectedIndex + 1].roleId) : undefined,
      close: () => setSelectedId(null),
    } : null,
    row, now, preferredTerm: filters.term, isTop: top.has(companyKey(row.company)), userId, loginHref,
    moreHref: feedHref(DEFAULT_FILTERS, { level: filters.level, company: row.company }), onToggleStar: userId ? toggleStar : null,
  });
  const divider = <div className="since-divider" role="separator">↑ {(newCount ?? lastNew + 1).toLocaleString("en-US")} new since your last visit{lastVisit ? ` · ${sinceLabel(lastVisit, now)}` : ""}</div>;

  return <>
    {error && <p className="notice error" role="alert" style={{ marginTop: 16 }}>{error}</p>}
    {filters.forYou ? <div className="row-list">
      {rows.map(row => <JobRow key={row.roleId} {...rowProps(row)} />)}
    </div> : sections.map((section, index) => {
      const first = section.split === null ? section.rows : section.rows.slice(0, section.split);
      const rest = section.split === null ? [] : section.rows.slice(section.split);
      return <section className="time-group" key={`${section.label}-${index}`} aria-label={section.label}>
        <div className="group-head"><span className="group-label">{section.label}</span><span className="mono">{section.rows.length}</span></div>
        <div className="row-list">{first.map((row) => <JobRow key={row.roleId} {...rowProps(row)} />)}</div>
        {section.split !== null && divider}
        {rest.length > 0 && <div className="row-list">{rest.map((row) => <JobRow key={row.roleId} {...rowProps(row)} />)}</div>}
      </section>;
    })}
    {!filters.forYou && <div className="load-more">
      {loadError && <p className="notice error" role="alert">{loadError}</p>}
      {hasMore && <button type="button" className="btn btn-lg" onClick={loadMore} disabled={loading}>{loading ? "Loading…" : "Load more"}</button>}
      <span className="muted mono" role="status">{rows.length.toLocaleString("en-US")}{hasMore && total !== null && total > rows.length ? ` of ${total.toLocaleString("en-US")}` : ""} roles shown</span>
    </div>}
  </>;
}
