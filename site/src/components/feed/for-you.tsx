import Link from "next/link";
import { feedHref, fetchTopCompanies, type DB, type FeedFilters, type FeedRow } from "@/lib/feed";
import { readFeedIndex } from "@/lib/posting-index";
import { loadProfile } from "@/lib/recommendation-profile";
import { hasPreferences } from "@/lib/recommendations";
import { shortlist } from "@/lib/recommendation-feed";
import { PostingCoverage } from "./posting-coverage";
import { DegreeTabs } from "./degree-tabs";
import { FilterBar } from "./filter-bar";
import { FeedList } from "./feed-list";
import { RecommendationHeader } from "./recommendation-view";

type Props = {
  db: DB; filters: FeedFilters; userId: string | null; sessionError: boolean;
  now: number; tz: string; openSearch: boolean;
};

export async function ForYou({ db, filters, userId, sessionError, now, tz, openSearch }: Props) {
  if (!userId || sessionError) {
    return <RecommendationHeader filters={filters} state={sessionError ? "error" : "signed-out"} count={0} />;
  }
  const { index, closed } = await readFeedIndex(now);
  let rows: FeedRow[];
  let topCompanies: string[];
  let topOnly: boolean;
  try {
    topCompanies = await fetchTopCompanies(db, userId, true);
    const profile = await loadProfile(db, userId, topCompanies);
    topOnly = profile.preferences.only_top_companies;
    if (!hasPreferences(profile)) return <RecommendationHeader filters={filters} state="setup" count={0} />;
    if (!index && (filters.pay || filters.sponsor)) {
      return <p className="notice">Posting filters are unavailable. <Link href={feedHref(filters, { pay: false, sponsor: "" })}>Remove posting filters</Link></p>;
    }
    rows = await shortlist(db, filters, { now, closed, topCompanies, listings: index?.jobs }, profile);
  } catch {
    return <RecommendationHeader filters={filters} state="error" count={0} />;
  }
  return <>
    <DegreeTabs filters={filters} bs={null} grad={null} />
    <FilterBar indexed={Boolean(index)} key={feedHref(filters)} filters={filters} signedIn openSearch={openSearch} />
    {index && <PostingCoverage filters={filters} checked={index.checked} total={index.total} />}
    <div className="results">
      <RecommendationHeader filters={filters} state={rows.length ? "ready" : "empty"} count={rows.length} topOnly={topOnly} />
      {rows.length > 0 && <FeedList key={feedHref(filters) + now} initialRows={rows} initialHasMore={false}
        filters={filters} total={rows.length} userId={userId} topCompanies={topCompanies}
        now={now} tz={tz} lastVisit={null} newCount={null} loginHref={`/login?next=${encodeURIComponent(feedHref(filters))}`} />}
    </div>
  </>;
}
