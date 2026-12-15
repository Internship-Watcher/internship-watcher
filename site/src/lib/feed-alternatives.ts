import { POSTED, POSTED_OPTIONS, POSTED_LABEL, feedHref, type FeedContext, type FeedFilters } from "./feed.ts";
import type { Candidate } from "./recommendation-types.ts";
import { selectFeed, type FeedSelection } from "./feed-selection.ts";

// Only called on an empty first page. Reuse the same snapshot, including closed
// listings and personal companies, without another database or network request.
export function feedAlternatives(
  counts: FeedSelection["counts"], jobs: Candidate[], filters: FeedFilters,
  context: FeedContext & { lastVisit: number | null },
) {
  const choices: { href: string; label: string; count: number }[] = [];
  if (filters.posted !== "45d") {
    const wider = selectFeed(jobs, { ...filters, posted: "45d" }, context).jobs;
    if (wider.length) {
      // Results are newest first. Offer the shortest window with a match.
      const newest = Date.parse(wider[0].first_seen);
      const posted = POSTED_OPTIONS.find(key => newest >= context.now - POSTED[key]);
      if (posted) {
        const cutoff = context.now - POSTED[posted];
        const count = wider.filter(job => Date.parse(job.first_seen) >= cutoff).length;
        choices.push({ href: feedHref(filters, { posted }), label: `Search the ${POSTED_LABEL[posted]}`, count });
      }
    }
  }
  const level = filters.level === "bs" ? "grad" : "bs";
  if (counts[level]) choices.push({ href: feedHref(filters, { level }),
    label: level === "grad" ? "Show graduate roles" : "Show undergraduate roles", count: counts[level] });
  return choices;
}
