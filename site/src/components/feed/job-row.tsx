"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "@/components/app-link";
import { useRouter } from "next/navigation";
import { writeTracking } from "@/lib/feed-tracking";
import { loadClient } from "@/lib/supabase/lazy-client";
import { ageLabel, inferCategory } from "@/lib/classify";
import { ArrowIcon, BookmarkIcon, ChevronIcon, PinIcon } from "@/components/shell/icons";
import { JobDetails, type DetailNavigation } from "./job-details";
import { postingUrl } from "@/lib/job-link";
import { openingPlaces } from "@/lib/opening-places";
import { CompanyMark } from "./company-mark";
import type { FeedOpening, FeedRow } from "@/lib/feed";

type OpeningState = { trackerId: string; status: string | null; version: string | null; busy: boolean; error: ReactNode };

type Props = {
  onDismiss?: (key: string) => void; dismissBusy?: boolean;
  row: FeedRow; now: number; preferredTerm: string; isTop: boolean; userId: string | null; loginHref: string; moreHref: string;
  onOpen: () => void; navigation: DetailNavigation | null;
  onToggleStar: ((company: string) => void) | null;
};

export function JobRow({ onDismiss, dismissBusy, row, now, preferredTerm, isTop, userId, loginHref, moreHref, onToggleStar, onOpen, navigation }: Props) {
  const router = useRouter();
  const [states, setStates] = useState<Record<string, OpeningState>>({});
  const [pay, setPay] = useState<string | null>(row.signals?.pay ?? null);
  const grouped = row.openings.length > 1;

  function stateFor(opening: FeedOpening): OpeningState {
    const tracking = typeof opening.tracking === "string" ? null : opening.tracking;
    return states[opening.id] ?? {
      trackerId: tracking?.jobId ?? opening.id, status: tracking?.status ?? null,
      version: tracking?.updatedAt ?? null, busy: false, error: "",
    };
  }

  function update(opening: FeedOpening, state: OpeningState) {
    setStates(current => ({ ...current, [opening.id]: state }));
  }

  const tracked = row.openings.some(opening => stateFor(opening).status || opening.tracking === "multiple");
  const savedCount = row.openings.filter(opening => stateFor(opening).status === "saved").length;
  const appliedCount = row.openings.filter(opening => {
    const status = stateFor(opening).status;
    return status && status !== "saved";
  }).length;
  const multipleCount = row.openings.filter(opening => opening.tracking === "multiple").length;
  const total = row.openings.length;
  const openingsLabel = openingPlaces(row.openings).length === 1
    ? `${total} openings` : `+${total - 1} more ${total === 2 ? "opening" : "openings"}`;
  const error = row.openings.map(opening => stateFor(opening).error).find(Boolean);
  // Feeds sometimes store placeholders such as "N/A"; only real season terms are worth a tag.
  const seasons = row.terms.filter((value) => /^(Summer|Fall|Spring|Winter) 20\d\d$/.test(value));
  const term = preferredTerm && seasons.includes(preferredTerm) ? preferredTerm : seasons[0];
  const category = inferCategory(row.title, row.category);
  const url = postingUrl(row.url);
  const trigger = useRef<HTMLButtonElement>(null);

  async function changeStatus(opening: FeedOpening, next: "saved" | "applied" | null) {
    if (!userId) { router.push(loginHref); return; }
    const state = stateFor(opening);
    const { status, trackerId, version } = state;
    if (state.busy || (status && status !== "saved") || typeof opening.tracking === "string") return;
    update(opening, { ...state, status: next, busy: true, error: "" });
    try {
      if (status === "saved" && !next && !version) throw new Error("Unknown tracker version");
      const { data, error } = await writeTracking(await loadClient(), userId, trackerId, status === "saved", next, version ?? undefined);
      if (error) throw error;
      update(opening, {
        trackerId: data?.job_id ?? trackerId,
        status: data && "status" in data && typeof data.status === "string" ? data.status : next,
        version: data?.updated_at ?? null, busy: false, error: "",
      });
    } catch {
      update(opening, { ...state, error: status === "saved" && !next
        ? <>Couldn’t unsave: this role has notes or changed in the tracker. <Link href="/tracker">Remove it from the tracker</Link> instead.</>
        : "Couldn’t update this role. Refresh to check its latest status." });
    }
  }

  // `name` tells one opening's controls apart from another's for screen readers.
  function actions(opening: FeedOpening, expanded: boolean, name?: string) {
    const named = (text: string) => name ? `${text}, ${name}` : undefined;
    const { status, busy } = stateFor(opening);
    const tracked = Boolean(status);
    const applied = tracked && status !== "saved";
    if (opening.tracking === "unavailable") {
      return <button className="btn" type="button" aria-label={named("Retry tracker")} onClick={() => router.refresh()}>Retry tracker</button>;
    }
    if (opening.tracking === "multiple") {
      return <Link className="btn" href="/tracker" aria-label={named("Review in tracker")} title="Multiple tracker entries for this role">Review in tracker</Link>;
    }
    const label = tracked ? "Saved" : "Save";
    return <>
      <button type="button" className="act save" aria-pressed={tracked} disabled={busy || applied}
        onClick={() => changeStatus(opening, tracked ? null : "saved")} aria-label={named(label) ?? label} title={tracked ? "Saved" : "Save role"}>
        <BookmarkIcon />{expanded && label}
      </button>
      <button type="button" className="act applied" aria-pressed={applied} disabled={busy || applied}
        aria-label={named(applied ? "Applied" : "Mark applied")} onClick={() => changeStatus(opening, "applied")}>{applied ? "Applied ✓" : "Mark applied"}</button>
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
          disabled={stateFor(row).busy || dismissBusy} onClick={() => onDismiss(row.dismissalKey!)}>Not interested</button>}
      </div>}
      <div className="job-meta">
        {row.location && <span className="location"><PinIcon />{row.location}</span>}
        {grouped && <button type="button" className="role-openings" aria-haspopup="dialog" onClick={onOpen}>
          {openingsLabel}<span className="sr-only"> for {row.title} at {row.company}</span><ChevronIcon />
        </button>}
        {row.signals?.sponsorship && <span className="job-snippet">{row.signals.viaFeed ? "Sponsorship reported by feed" : row.signals.sponsorship === "welcome" ? "Sponsorship possible" : "Sponsorship mentioned"}</span>}
        {pay && <span className="role-pay">{pay}</span>}
        {term && !row.reasons?.includes(term) && <span className="tag">{term}</span>}
        {category && !row.reasons?.includes(category) && <span className="tag">{category}</span>}
        {row.moreCount > 0 && <span className="job-snippet"><Link href={moreHref} title="All roles at this company for this degree, last 45 days">+{row.moreCount} more at {row.company}</Link></span>}
        <span className="age" title={new Date(row.firstSeen).toUTCString()}>{ageLabel(row.firstSeen, now)}</span>
      </div>

    </div>
    {!grouped && <div className="job-actions">{actions(row, false)}</div>}
    {grouped && tracked && <div className="job-actions">
      {savedCount > 0 && <span className="role-state"><BookmarkIcon size={13} />{savedCount} of {total} saved</span>}
      {appliedCount > 0 && <span className="role-state"><span aria-hidden="true">✓</span>{appliedCount} of {total} applied</span>}
      {multipleCount > 0 && <span className="role-state">{multipleCount} of {total} in tracker</span>}
    </div>}
    {navigation && <JobDetails row={row} onPay={setPay} url={url} category={category} seasons={seasons} moreHref={moreHref}
      actions={(opening, name) => actions(opening, true, name)} openingError={opening => stateFor(opening).error}
      isTracked={opening => Boolean(stateFor(opening).status) || opening.tracking === "multiple"} now={now} trigger={trigger} navigation={navigation} />}
    {!navigation && error && <p className="row-error" role="alert">{error}</p>}
  </article>;
}
