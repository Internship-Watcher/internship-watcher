"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { writeTracking } from "@/lib/feed-tracking";
import { createClient } from "@/lib/supabase/client";
import { ageLabel, inferCategory } from "@/lib/classify";
import { ArrowIcon, BookmarkIcon, PinIcon } from "@/components/shell/icons";
import { CompanyMark } from "./company-mark";
import type { FeedRow } from "@/lib/feed";

type Props = {
  row: FeedRow; now: number; preferredTerm: string; isTop: boolean; userId: string | null; loginHref: string; moreHref: string;
  onToggleStar: ((company: string) => void) | null;
};

function safeUrl(url: string) {
  try { return ["http:", "https:"].includes(new URL(url).protocol) ? url : null; } catch { return null; }
}

export function JobRow({ row, now, preferredTerm, isTop, userId, loginHref, moreHref, onToggleStar }: Props) {
  const router = useRouter();
  const tracking = typeof row.tracking === "string" ? null : row.tracking;
  const trackerId = tracking?.jobId ?? row.id;
  const [status, setStatus] = useState<string | null>(tracking?.status ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tracked = Boolean(status);
  const applied = Boolean(status) && status !== "saved";
  // Feeds sometimes store placeholders such as "N/A"; only real season terms are worth a tag.
  const seasons = row.terms.filter((value) => /^(Summer|Fall|Spring|Winter) 20\d\d$/.test(value));
  const term = preferredTerm && seasons.includes(preferredTerm) ? preferredTerm : seasons[0];
  const category = inferCategory(row.title, row.category);
  const href = safeUrl(row.url);

  async function changeStatus(next: "saved" | "applied" | null) {
    if (!userId) { router.push(loginHref); return; }
    if (busy || applied || typeof row.tracking === "string") return;
    setBusy(true);
    setError("");
    setStatus(next);
    try {
      const { error } = await writeTracking(createClient(), userId, trackerId, status === "saved", next);
      if (error) throw error;
    } catch {
      setStatus(status);
      setError("Couldn’t update this role. Refresh to check its latest status.");
    } finally {
      setBusy(false);
    }
  }

  return <article className={`job-row${isTop ? " top" : ""}`}>
    <CompanyMark company={row.company} />
    <div className="job-main">
      <div className="job-line1">
        {href ? <a className="job-title" href={href} target="_blank" rel="noopener noreferrer">{row.title} <ArrowIcon /></a> : <span className="job-title">{row.title}</span>}
        <span className="job-company">{row.company}
          {onToggleStar
            ? <button type="button" className="star" aria-pressed={isTop} onClick={() => onToggleStar(row.company)} aria-label={isTop ? `Remove ${row.company} from your companies` : `Add ${row.company} to your companies`} title={isTop ? "In your companies" : "Add to your companies"}>{isTop ? "★" : "☆"}</button>
            : isTop && <span className="star on" role="img" aria-label="Top company">★</span>}
        </span>
      </div>
      <div className="job-meta">
        {row.location && <span className="location"><PinIcon />{row.location}</span>}
        {term && <span className="tag">{term}</span>}
        {category && <span className="tag">{category}</span>}
        {row.moreCount > 0 && <span className="job-snippet"><Link href={moreHref} title="All roles at this company for this degree, last 45 days">+{row.moreCount} more<span className="sr-only"> at {row.company}</span></Link></span>}
        <span className="age" title={new Date(row.firstSeen).toUTCString()}>{ageLabel(row.firstSeen, now)}</span>
      </div>

    </div>
    <div className="job-actions">
      {row.tracking === "unavailable" ? <button className="btn" type="button" onClick={() => router.refresh()}>Retry tracker</button> :
        row.tracking === "multiple" ? <Link className="btn" href="/tracker" title="Multiple tracker entries for this role">Review in tracker</Link> : <>
      <button type="button" className="act save" aria-pressed={tracked} disabled={busy || applied} onClick={() => changeStatus(tracked ? null : "saved")} aria-label={tracked ? "Saved" : "Save"} title={tracked ? "Saved" : "Save role"}><BookmarkIcon /></button>
      <button type="button" className="act applied" aria-pressed={applied} disabled={busy || applied} onClick={() => changeStatus("applied")}>{applied ? "Applied ✓" : "Mark applied"}</button>
      </>}
    </div>
    {error && <p className="row-error" role="alert">{error}</p>}
  </article>;
}
