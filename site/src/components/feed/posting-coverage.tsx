import type { FeedFilters } from "@/lib/feed";

export function PostingCoverage({ filters, checked, total }: { filters: FeedFilters; checked: number; total: number }) {
  if (!filters.pay && !filters.sponsor) return null;
  return <p className="posting-coverage">
    The last full scan checked descriptions for {checked.toLocaleString("en-US")} of {total.toLocaleString("en-US")} postings across the feed.
    {filters.sponsor && " Matches may also include sponsorship reported by listing feeds."}
    {filters.sponsor === "mentioned" && " Includes employers that decline sponsorship."}
    {filters.sponsor === "welcome" && " Check the posting for conditions. Sponsorship is not guaranteed."}
  </p>;
}
