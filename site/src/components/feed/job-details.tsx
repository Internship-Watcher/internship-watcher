"use client";

import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowIcon, PinIcon } from "@/components/shell/icons";
import type { FeedOpening, FeedRow } from "@/lib/feed";
import { formatFirstSeen } from "@/lib/first-seen";
import { ageLabel } from "@/lib/classify";
import { boardReference, postingUrl } from "@/lib/job-link";
import { PostingHighlights } from "./posting-highlights";
import { CompanyMark } from "./company-mark";

const sources = new Map(Object.entries({
  ashby: "Ashby", greenhouse: "Greenhouse", lever: "Lever", jobright: "Jobright",
  simplify: "Simplify", smartrecruiters: "SmartRecruiters", workday: "Workday", vanshb03: "Vansh",
}));

function Description({ row, onPay }: { row: FeedRow; onPay: Props["onPay"] }) {
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const res = await fetch(`/api/job-description?id=${encodeURIComponent(row.id)}`, { signal });
        if (!res.ok) throw new Error();
        const result = await res.json();
        if (!signal.aborted) setText(result.text ?? "");
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [row.id, attempt]);

  if (failed) return <div role="status" className="detail-message">Couldn’t load the description.{" "}
    <button className="link-btn" type="button" onClick={() => { setFailed(false); setAttempt(attempt + 1); }}>Retry</button></div>;
  if (text === null) return <div role="status" className="detail-message">Loading description…</div>;
  return text ? <>
    {row.source === "jobright" && <p className="detail-message">Jobright summary. Employer sponsorship history doesn’t confirm eligibility for this role. Check the original posting.</p>}
    <PostingHighlights text={text} onPay={onPay} />
  </>
    : <p className="detail-message">Open the original posting for the full description.</p>;
}

export type DetailNavigation = {
  position: number;
  count: number;
  previous?: () => void;
  next?: () => void;
  close: () => void;
};

type Props = {
  row: FeedRow; url: URL | null; category: string | null; seasons: string[];
  onPay: (pay: string | null) => void;
  moreHref: string; now: number; actions: (opening: FeedOpening) => ReactNode; openingError: (opening: FeedOpening) => string; navigation: DetailNavigation; trigger: RefObject<HTMLButtonElement | null>;
};

export function JobDetails({ row, url, category, seasons, moreHref, now, actions, openingError, navigation, trigger, onPay }: Props) {
  const { previous, next, position, count, close: onClose } = navigation;
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [copy, setCopy] = useState("Copy link");
  useLayoutEffect(() => {
    const el = dialog.current!;
    trigger.current?.focus({ preventScroll: true });
    el.showModal();
    el.querySelector<HTMLButtonElement>(".detail-close")?.focus({ preventScroll: true });
    return () => el.close();
  }, [trigger]);

  async function copyLink() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url.href);
      setCopy("Copied!");
    } catch {
      setCopy("Copy failed");
    }
  }

  const grouped = row.openings.length > 1;
  const error = openingError(row);
  const found = formatFirstSeen(row.firstSeen);
  const ref = boardReference(row.id, row.url);
  return <dialog className="job-details" ref={dialog} aria-labelledby={title}
    onKeyDown={(event) => {
      if (event.altKey || event.ctrlKey || event.shiftKey || event.metaKey || event.repeat) return;
      if (event.key === "ArrowLeft") previous?.();
      if (event.key === "ArrowRight") next?.();
    }}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="detail-sheet">
      <header className="detail-head">
        <div className="detail-nav">
          <button type="button" disabled={!previous} onClick={previous} aria-label="Previous role" title="Previous role (←)">‹</button>
          <span className="mono" aria-label={`Role ${position} of ${count} loaded`}>{position} / {count}</span>
          <button type="button" disabled={!next} onClick={next} aria-label="Next role" title="Next role (→)">›</button>
        </div>
        {url && <button type="button" className="detail-copy" onClick={copyLink} aria-live="polite">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2"/>
          </svg>{copy}
        </button>}
        <button type="button" className="icon-btn detail-close" onClick={onClose} aria-label="Close job details">
          <svg width="18" height="18" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m4 4 12 12M16 4 4 16"/></svg>
        </button>
      </header>
      <div className="detail-scroll" tabIndex={0} role="region" aria-label="Role information">
        <div className="detail-company"><CompanyMark company={row.company} />{row.company}</div>
        <h2 id={title}>{row.title}</h2>
        {row.location && <div className="location"><PinIcon size={16} />{row.location}</div>}
        <dl className="detail-facts">
          {category && <div><dt>Category</dt><dd>{category}</dd></div>}
          {!!seasons.length && <div><dt>Term</dt><dd>{seasons.join(" · ")}</dd></div>}
          {found && <div><dt>First seen</dt><dd><time dateTime={found.iso}>{found.label}</time></dd></div>}
          <div><dt>Source</dt><dd>{sources.get(row.source) ?? row.source}</dd></div>
        </dl>
        {row.signals?.viaFeed && <p className="detail-message">The listing feed reports sponsorship is available. Check the employer’s requirements before applying.</p>}
        {ref ? <Description row={row} onPay={onPay} /> : <p className="detail-message">{url
          ? "The full description and requirements are available on the original posting."
          : "No description or application link is available for this role."}</p>}
        {grouped && <ul aria-label="Openings">
          {row.openings.map(opening => {
            const link = postingUrl(opening.url);
            const error = openingError(opening);
            return <li key={opening.id}>
              <span>{opening.location || "Location unavailable"}</span>{" "}
              <time dateTime={opening.firstSeen}>{ageLabel(opening.firstSeen, now)}</time>{" "}
              {link && <a href={link.href} target="_blank" rel="noopener noreferrer">View posting</a>}{" "}
              {actions(opening)}
              {error && <p role="alert">{error}</p>}
            </li>;
          })}
        </ul>}
        {row.moreCount > 0 && <Link href={moreHref} onClick={onClose} className="detail-more">More roles at {row.company} →</Link>}
      </div>
      {!grouped && <footer className="detail-footer">
        {error && <p className="row-error" role="alert">{error}</p>}
        {url ? <a className="btn btn-primary btn-lg" href={url.href} target="_blank" rel="noopener noreferrer">
          View posting <ArrowIcon size={17} />
        </a> : <p className="muted">Application link unavailable</p>}
        <div className="detail-actions">{actions(row)}</div>
      </footer>}
    </div>
  </dialog>;
}
