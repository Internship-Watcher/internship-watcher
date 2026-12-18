"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { writeTracking } from "@/lib/feed-tracking";
import { createClient } from "@/lib/supabase/client";
import { ageLabel, inferCategory } from "@/lib/classify";
import { ArrowIcon, BookmarkIcon, PinIcon } from "@/components/shell/icons";
import { JobDetails, type DetailNavigation } from "./job-details";
import { postingUrl } from "@/lib/job-link";
import { CompanyMark } from "./company-mark";
import type { FeedRow } from "@/lib/feed";

type Props = {
  onDismiss?: (key: string) => void; dismissBusy?: boolean;
  row: FeedRow; now: number; preferredTerm: string; isTop: boolean; userId: string | null; loginHref: string; moreHref: string;
  onOpen: () => void; navigation: DetailNavigation | null;
  onToggleStar: ((company: string) => void) | null;
};

export function JobRow({ onDismiss, dismissBusy, row, now, preferredTerm, isTop, userId, loginHref, moreHref, onToggleStar, onOpen, navigation }: Props) {
  const router = useRouter();
  const tracking = typeof row.tracking === "string" ? null : row.tracking;
  const [trackerId, setTrackerId] = useState(tracking?.jobId ?? row.id);
  const [status, setStatus] = useState<string | null>(tracking?.status ?? null);
  // The row version this tab last saw; unsaving is refused if the tracker row changed since.
  const [version, setVersion] = useState<string | null>(tracking?.updatedAt ?? null);
  const [pay, setPay] = useState<string | null>(row.signals?.pay ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tracked = Boolean(status);
  const applied = Boolean(status) && status !== "saved";
  // Feeds sometimes store placeholders such as "N/A"; only real season terms are worth a tag.
  const seasons = row.terms.filter((value) => /^(Summer|Fall|Spring|Winter) 20\d\d$/.test(value));
  const term = preferredTerm && seasons.includes(preferredTerm) ? preferredTerm : seasons[0];
  const category = inferCategory(row.title, row.category);
  const url = postingUrl(row.url);
  const trigger = useRef<HTMLButtonElement>(null);

  async function changeStatus(next: "saved" | "applied" | null) {
    if (!userId) { router.push(loginHref); return; }
    if (busy || applied || typeof row.tracking === "string") return;
    setBusy(true);
    setError("");
    setStatus(next);
    try {
      if (status === "saved" && !next && !version) throw new Error("Unknown tracker version");
      const { data, error } = await writeTracking(createClient(), userId, trackerId, status === "saved", next, version ?? undefined);
      if (error) throw error;
      if (data) {
        setTrackerId(data.job_id);
        if ("status" in data && typeof data.status === "string") setStatus(data.status);
      }
      setVersion(data?.updated_at ?? null);
    } catch {
      setStatus(status);
      setError(status === "saved" && !next
        ? "Couldn’t unsave: this role has notes or changed in the tracker. Remove it from the tracker instead."
        : "Couldn’t update this role. Refresh to check its latest status.");
    } finally {
      setBusy(false);
    }
  }

  function actions(expanded: boolean) {
    if (row.tracking === "unavailable") {
      return <button className="btn" type="button" onClick={() => router.refresh()}>Retry tracker</button>;
    }
    if (row.tracking === "multiple") {
      return <Link className="btn" href="/tracker" title="Multiple tracker entries for this role">Review in tracker</Link>;
    }
    const label = tracked ? "Saved" : "Save";
    return <>
      <button type="button" className="act save" aria-pressed={tracked} disabled={busy || applied}
        onClick={() => changeStatus(tracked ? null : "saved")} aria-label={label} title={tracked ? "Saved" : "Save role"}>
        <BookmarkIcon />{expanded && label}
      </button>
      <button type="button" className="act applied" aria-pressed={applied} disabled={busy || applied}
        onClick={() => changeStatus("applied")}>{applied ? "Applied ✓" : "Mark applied"}</button>
    </>;
  }

  return <article className={`job-row${isTop ? " top" : ""}`}>
    <CompanyMark company={row.company} />
    <div className="job-main">
      <div className="job-line1">
        <div className="job-heading">
          <button type="button" className="job-title" ref={trigger} aria-haspopup="dialog" onClick={onOpen}>{row.title}</button>
          {url && <a className="job-external" href={url.href} target="_blank" rel="noopener noreferrer" aria-label={`Open original posting for ${row.title} in a new tab`} title="Open original posting"><ArrowIcon /></a>}
        </div>
        <span className="job-company">{row.company}
          {onToggleStar
            ? <button type="button" className="star" aria-pressed={isTop} onClick={() => onToggleStar(row.company)} aria-label={isTop ? `Remove ${row.company} from your companies` : `Add ${row.company} to your companies`} title={isTop ? "In your companies" : "Add to your companies"}>{isTop ? "★" : "☆"}</button>
            : isTop && <span className="star on" role="img" aria-label="Top company">★</span>}
        </span>
      </div>
      {row.reasons && <div className="recommendation-reasons">
        <span className="sr-only">Why this role matches</span>
        {row.reasons.map((reason, i) => <span key={i}>{reason}</span>)}
        {row.dismissalKey && onDismiss && !tracked && <button className="link-btn" type="button"
          disabled={busy || dismissBusy} onClick={() => onDismiss(row.dismissalKey!)}>Not interested</button>}
      </div>}
      <div className="job-meta">
        {row.location && <span className="location"><PinIcon />{row.location}</span>}
        {row.signals?.sponsorship && <span className="job-snippet">{row.signals.viaFeed ? "Sponsorship reported by feed" : row.signals.sponsorship === "welcome" ? "Sponsorship possible" : "Sponsorship mentioned"}</span>}
        {pay && <span className="role-pay">{pay}</span>}
        {term && !row.reasons?.includes(term) && <span className="tag">{term}</span>}
        {category && !row.reasons?.includes(category) && <span className="tag">{category}</span>}
        {row.moreCount > 0 && <span className="job-snippet"><Link href={moreHref} title="All roles at this company for this degree, last 45 days">+{row.moreCount} more<span className="sr-only"> at {row.company}</span></Link></span>}
        <span className="age" title={new Date(row.firstSeen).toUTCString()}>{ageLabel(row.firstSeen, now)}</span>
      </div>

    </div>
    <div className="job-actions">
      {actions(false)}
    </div>
    {navigation && <JobDetails row={row} onPay={setPay} url={url} category={category} seasons={seasons} moreHref={moreHref}
      actions={actions(true)} error={error} trigger={trigger} navigation={navigation} />}
    {!navigation && error && <p className="row-error" role="alert">{error}</p>}
  </article>;
}
