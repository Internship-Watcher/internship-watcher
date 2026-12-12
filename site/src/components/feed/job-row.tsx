"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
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
  const [status, setStatus] = useState(row.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tracked = Boolean(status);
  const applied = Boolean(status) && status !== "saved";
  // Feeds sometimes store placeholders such as "N/A"; only real season terms are worth a tag.
  const seasons = row.terms.filter((value) => /^(Summer|Fall|Spring|Winter) 20\d\d$/.test(value));
  const term = preferredTerm && seasons.includes(preferredTerm) ? preferredTerm : seasons[0];
  const category = inferCategory(row.title, row.category);
  const href = safeUrl(row.url);

  async function write(next: string | null, previous: string | null, request: () => PromiseLike<{ error: unknown }>) {
    setBusy(true); setError(""); setStatus(next);
    const { error: dbError } = await request();
    if (dbError) { console.error(dbError); setStatus(previous); setError("Couldn’t update this role. Try again."); }
    setBusy(false);
  }
  function toggleSave() {
    if (!userId) { router.push(loginHref); return; }
    if (busy || applied) return;
    const supabase = createClient();
    if (status === "saved") void write(null, status, () => supabase.from("user_jobs").delete().eq("user_id", userId).eq("job_id", row.id));
    else void write("saved", status, () => supabase.from("user_jobs").upsert({ user_id: userId, job_id: row.id, status: "saved" }, { onConflict: "user_id,job_id", ignoreDuplicates: true }));
  }
  function markApplied() {
    if (!userId) { router.push(loginHref); return; }
    if (busy || applied) return;
    const supabase = createClient();
    void write("applied", status, () => supabase.from("user_jobs").upsert({ user_id: userId, job_id: row.id, status: "applied" }, { onConflict: "user_id,job_id" }));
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
      <button type="button" className="act save" aria-pressed={tracked} disabled={busy || applied} onClick={toggleSave} aria-label={tracked ? "Saved" : "Save"} title={tracked ? "Saved" : "Save role"}><BookmarkIcon /></button>
      <button type="button" className="act applied" aria-pressed={applied} disabled={busy || applied} onClick={markApplied}>{applied ? "Applied ✓" : "Mark applied"}</button>
    </div>
    {error && <p className="row-error" role="alert">{error}</p>}
  </article>;
}
