import Link from "next/link";
import { feedHref, POSTED_LABEL, type FeedFilters } from "@/lib/feed";

const fmt = (value: number) => value.toLocaleString("en-US");

export function DegreeTabs({ filters, bs, grad }: { filters: FeedFilters; bs: number | null; grad: number | null }) {
  const tabs = [{ level: "bs" as const, label: "Undergrad (BS)", short: "Undergrad", count: bs }, { level: "grad" as const, label: "Grad (MS / PhD)", short: "Grad", count: grad }];
  return <div className="degree-bar">
    <nav aria-label="Degree level" className="degree-tabs">
      {tabs.map((tab) => <Link key={tab.level} aria-current={filters.level === tab.level ? "page" : undefined} className="degree-tab" href={feedHref(filters, { level: tab.level })} scroll={false}>
        <span className="desktop-only">{tab.label}</span><span className="mobile-only" style={{ display: "none" }}>{tab.short}</span> {!filters.forYou && <span className="count">{tab.count === null ? "—" : fmt(tab.count)}</span>}
      </Link>)}
    </nav>
    <div className="degree-total">{bs !== null && grad !== null && `${fmt(bs + grad)} roles · `}{POSTED_LABEL[filters.posted]}</div>
  </div>;
}
