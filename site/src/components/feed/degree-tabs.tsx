import Link from "@/components/app-link";
import { feedHref, POSTED_LABEL, type FeedFilters } from "@/lib/feed";

const fmt = (value: number) => value.toLocaleString("en-US");

export function DegreeTabs({ filters, bs, grad }: { filters: FeedFilters; bs: number | null; grad: number | null }) {
  const tabs = [{ level: "bs" as const, label: "Undergrad (BS)", short: "Undergrad", count: bs }, { level: "new" as const, label: "New grad", short: "New grad", count: null }, { level: "grad" as const, label: "Grad (MS / PhD)", short: "Grad", count: grad }];
  // Not a sum: a BS/MS role is counted under both tabs.
  const current = filters.level === "new" ? null : filters.level === "grad" ? grad : bs;
  return <div className="degree-bar">
    <nav aria-label="Degree level" className="degree-tabs">
      {tabs.map((tab) => <Link key={tab.level} aria-current={filters.level === tab.level ? "page" : undefined} className="degree-tab" href={feedHref(filters, { level: tab.level })} scroll={false}>
        <span className="desktop-only">{tab.label}</span><span className="mobile-only" style={{ display: "none" }}>{tab.short}</span> {tab.level === "new" ? <span className="count">Soon</span> : !filters.forYou && <span className="count">{tab.count === null ? "—" : fmt(tab.count)}</span>}
      </Link>)}
    </nav>
    <div className="degree-total">{current !== null && `${fmt(current)} ${current === 1 ? "role" : "roles"} · `}{filters.level !== "new" && POSTED_LABEL[filters.posted]}</div>
  </div>;
}
