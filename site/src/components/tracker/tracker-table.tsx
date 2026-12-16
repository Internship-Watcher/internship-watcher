"use client";

import { useState } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { CompanyMark } from "@/components/feed/company-mark";
import { trackerHref } from "@/lib/job-link";
import { statuses } from "@/lib/utils";
import type { ApplicationStatus } from "@/lib/database.types";
import { HistoryPopover } from "./history-popover";
import { StatusPill } from "./status-pill";
import { defaultQuery, type PostingFilter, saveTrackerEdit, trackerPage, trackerWithHistory, type TrackerPage, type TrackerQuery, type SortKey } from "@/lib/tracker";
import { trackerCsv } from "@/lib/tracker-csv";

const filters = ["all", ...statuses] as const;
type Filter = (typeof filters)[number];
const labels: Record<Filter, string> = {
  all: "All", saved: "Saved", applied: "Applied", interviewing: "Interviewing", offer: "Offer", rejected: "Rejected", withdrawn: "Withdrawn",
};

const postingFilters = ["all", "open", "closed"] as const;
const postingLabels: Record<PostingFilter, string> = { all: "All postings", open: "Open postings", closed: "Closed postings" };

function dateValue(value: string | null) {
  if (!value) return "";
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])) : new Date(value);
  const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
  return date.toLocaleDateString(undefined, options);
}

function todayLocal() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function TrackerTable({ initialPage, userId, initialStatusCounts }: {
  initialPage: TrackerPage;
  userId: string;
  initialStatusCounts: Record<ApplicationStatus, number>;
}) {
  const [page, setPage] = useState(initialPage);
  const [query, setQuery] = useState(defaultQuery);
  const { filter, sort, ascending } = query;
  const posting = query.posting ?? "all";
  const [statusCounts, setStatusCounts] = useState(initialStatusCounts);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"loading" | "saving" | "exporting" | null>(null);
  const [savedRows, setSavedRows] = useState<string[]>([]);
  const totalCount = initialPage.total;
  const counts: Record<Filter, number> = { all: totalCount, ...statusCounts };

  async function load(next: TrackerQuery, append = false) {
    setBusy("loading");
    setMessage("");
    try {
      const result = await trackerWithHistory(createClient(), userId, next, append ? page.rows.length : 0);
      const rows = append ? [...page.rows, ...result.rows] : result.rows;
      if (append && (result.total !== page.total || new Set(rows.map(row => row.jobId)).size !== rows.length)) {
        setMessage("Your tracker changed. Refresh before loading more.");
        return;
      }
      setPage({ rows, total: result.total });
      setQuery(next);
    } catch {
      setMessage("We couldn’t load those applications. Please try again.");
    } finally {
      setBusy(null);
    }
  }

  async function update(row: TrackerPage["rows"][number], values: { status: ApplicationStatus } | { notes: string }) {
    setMessage("");
    setBusy("saving");
    setSavedRows(current => current.filter(id => id !== row.jobId));
    const db = createClient();
    let saved = false;
    try {
      const updated = await saveTrackerEdit(db, userId, row, values);
      if (!updated) {
        setMessage("This application changed or was removed. Copy any unsaved notes and refresh before retrying.");
        return;
      }
      saved = true;
      if (row.status !== updated.status) {
        setStatusCounts(current => ({ ...current, [row.status]: current[row.status] - 1, [updated.status]: current[updated.status] + 1 }));
      }
      // A status change can move a row between filters or change its dates and history.
      if ("status" in values || sort === "notes") {
        const fresh = await trackerWithHistory(db, userId, query);
        while (fresh.rows.length < Math.min(page.rows.length, fresh.total)) {
          const more = await trackerWithHistory(db, userId, query, fresh.rows.length);
          if (!more.rows.length || more.total !== fresh.total) throw new Error("Tracker changed");
          fresh.rows.push(...more.rows);
        }
        setPage(fresh);
      } else {
        setPage({ ...page, rows: page.rows.map(item => item.jobId === row.jobId
          ? { ...item, notes: updated.notes, updatedAt: updated.updated_at } : item) });
      }
      if ("notes" in values) {
        setSavedRows(current => [...current, row.jobId]);
        window.setTimeout(() => setSavedRows(current => current.filter(id => id !== row.jobId)), 2000);
      }
    } catch {
      setMessage(saved ? "Update saved, but the tracker couldn’t reload. Please refresh." : "We couldn’t save that update. Please try again.");
    } finally {
      setBusy(null);
    }
  }

  async function exportCsv() {
    setBusy("exporting");
    setMessage("");
    try {
      const db = createClient();
      const csv = await trackerCsv((offset, limit) => trackerPage(db, userId, query, offset, limit));
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      link.download = "intrn-tracker.csv";
      link.click();
      URL.revokeObjectURL(link.href);
    } catch {
      setMessage("We couldn’t export all matching applications. Refresh and try again.");
    } finally {
      setBusy(null);
    }
  }

  function sortHeader(key: SortKey, label: string) {
    const active = sort === key;
    return <th aria-sort={active ? ascending ? "ascending" : "descending" : "none"} key={key}>
      <button type="button" className="tr-sort" disabled={!!busy} onClick={() => load({ ...query, sort: key, ascending: !active || !ascending })}>{label}<span aria-hidden="true">{active ? ascending ? "↑" : "↓" : ""}</span></button>
    </th>;
  }

  return <>
    <header className="tr-heading">
      <div className="tr-title-line"><h1>Tracker</h1><span className="tr-row-count mono">{totalCount.toLocaleString()} roles</span></div>
    </header>
    <div className="tr-toolbar">
      <div className="tr-filters" role="group" aria-label="Filter tracker by status">
        {filters.map((value) => <button className="chip" type="button" key={value} aria-pressed={filter === value} disabled={!!busy} onClick={() => load({ ...query, filter: value })}>
          {labels[value]} <span className="value">{counts[value]}</span>
        </button>)}
      </div>
      <div className="tr-filters" role="group" aria-label="Filter tracker by posting">
        {postingFilters.map((value) => <button className="chip" type="button" key={value} aria-pressed={posting === value} disabled={!!busy} onClick={() => load({ ...query, posting: value })}>
          {postingLabels[value]}
        </button>)}
      </div>
      <button className="btn tr-export" type="button" disabled={!!busy || !page.total} onClick={exportCsv}>{busy === "exporting" ? "Exporting…" : "Export CSV"} <span aria-hidden="true">↓</span></button>
    </div>
    {message && <p className="error-text tr-message" role="alert">{message}</p>}

    {!totalCount ? <section className="panel tr-empty">
      <h2>Start your tracker</h2>
      <p>Save a role from the feed and it shows up here.</p>
      <Link className="btn tr-feed-link" href="/">Go to the feed</Link>
    </section> : !page.total ? <p className="tr-no-matches">No {posting === "all" ? "" : `${posting} posting `}{labels[filter].toLowerCase()} roles in your tracker.</p> : <>
      <div className="tr-table-wrap">
        <table className="tr-table">
          <thead><tr>
            {sortHeader("company", "Company")}{sortHeader("title", "Role")}{sortHeader("status", "Status")}{sortHeader("appliedAt", "Applied")}{sortHeader("followUpOn", "Follow up")}{sortHeader("notes", "Notes")}
            <th><span className="tr-static-heading">History</span></th>
          </tr></thead>
          <tbody>{page.rows.map((row) => {
            const overdue = row.status === "applied" && !!row.followUpOn && row.followUpOn <= todayLocal();
            const saved = savedRows.includes(row.jobId);
            const href = trackerHref(row.url);
            return <tr key={row.jobId}>
              <td className="tr-company" data-label="Company"><CompanyMark company={row.company} /><span className="tr-company-name">{row.company}</span></td>
              <td className="tr-role" data-label="Role">{href ? <a href={href} target="_blank" rel="noopener noreferrer" aria-label={row.postingClosed ? `${row.title} (posting closed)` : undefined}>{row.title}<span aria-hidden="true"> ↗</span></a> : row.title}{row.postingClosed && <span className="tr-closed" title="This posting is no longer listed by the company">Posting closed</span>}</td>
              <td className="tr-status-cell" data-label="Status"><StatusPill disabled={!!busy} title={row.title} status={row.status} onChange={(status) => update(row, { status })} /></td>
              <td className="tr-date" data-label="Applied">{dateValue(row.appliedAt) && <time className="mono" dateTime={row.appliedAt ?? undefined}>{dateValue(row.appliedAt)}</time>}</td>
              <td className={`tr-date${overdue ? " tr-overdue" : ""}`} data-label="Follow up">{dateValue(row.followUpOn) && <time className="mono" dateTime={row.followUpOn ?? undefined}>{dateValue(row.followUpOn)}</time>}</td>
              <td className="tr-notes" data-label="Notes"><div className="tr-note-wrap"><input key={row.updatedAt} readOnly={!!busy} className="input" aria-label={`Notes for ${row.title}`} defaultValue={row.notes ?? ""} maxLength={5000} onBlur={(event) => { if (event.currentTarget.value !== (row.notes ?? "")) update(row, { notes: event.currentTarget.value }); }} placeholder="Add a note…" />
                <span className={`tr-saved${saved ? " is-visible" : ""}`} aria-live="polite">Saved</span></div></td>
              <td className="tr-history-cell" data-label="History"><HistoryPopover events={row.events} title={row.title} /></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      {page.rows.length < page.total && <div className="tr-load-more"><button className="btn" type="button" disabled={!!busy} onClick={() => load(query, true)}>{busy === "loading" ? "Loading…" : "Load more"}</button></div>}
    </>}
  </>;
}
