"use client";

import { useState } from "react";
import Link from "next/link";
import { CompanyMark } from "./company-mark";
import { feedHref, type DigestEntry, type FeedFilters } from "@/lib/feed";

const MAX_CHIPS = 7;

export function Digest({ noCompanies, entries, total, filters, signedIn, sinceVisit, loginHref }: { noCompanies: boolean; entries: DigestEntry[]; total: number; filters: FeedFilters; signedIn: boolean; sinceVisit: boolean; loginHref: string }) {
  const [expanded, setExpanded] = useState(false);
  if (noCompanies) return <section className="panel digest" aria-label="Your companies">
    <div className="digest-head"><strong>Your companies</strong><span className="muted">Star a company to see its new roles here. <Link href="/settings#companies" className="digest-add">Add companies</Link></span></div>
  </section>;
  if (!total) return null;
  const shown = expanded ? entries : entries.slice(0, MAX_CHIPS);
  const label = `${total.toLocaleString("en-US")} new ${total === 1 ? "role" : "roles"} ${sinceVisit ? "since your last visit" : "in the last 24 hours"}`;
  return <section className="panel digest" aria-label="New roles">
    <div className="digest-head">
      <div><strong>{signedIn ? "Your companies" : "Top companies"}</strong><span className="muted">{label}</span></div>

    </div>
    <div className="digest-chips">
      {shown.map((entry) => <Link prefetch={false} key={entry.name} className="digest-chip" href={feedHref({ ...filters, company: entry.name, top: false })} aria-label={`${entry.name}: ${entry.count} new`}>
        <CompanyMark company={entry.name} /><span className="digest-name">{entry.name}</span> <span className="plus">+{entry.count}</span>
      </Link>)}
      {entries.length > MAX_CHIPS && <button type="button" className="digest-chip digest-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show fewer" : `+${entries.length - MAX_CHIPS} more`}
      </button>}
    </div>
    <div className="digest-footer">
      {signedIn ? <Link href="/settings#companies">Edit your companies</Link> : <Link href={loginHref}>Sign in to choose your companies</Link>}
    </div>
  </section>;
}
