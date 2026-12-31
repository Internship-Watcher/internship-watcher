import { POSTED, POSTED_OPTIONS, POSTED_LABEL, feedHref, type FeedContext, type FeedFilters } from "./feed.ts";
import type { Candidate } from "./recommendation-types.ts";
import { selectFeed } from "./feed-selection.ts";

// Only called on an empty first page. Reuse the same snapshot, including closed
// listings and personal companies, without another database or network request.
export function feedAlternatives(
  jobs: Candidate[], filters: FeedFilters,
  context: FeedContext & { lastVisit: number | null },
) {
  const choices: { href: string; label: string; count: number }[] = [];
  if (filters.posted !== "45d") {
    const wider = selectFeed(jobs, { ...filters, posted: "45d" }, context).jobs;
    if (wider.length) {
      // Short windows use first sighting; the default window uses activity.
      const newest = wider.reduce((latest, job) => Math.max(latest, Date.parse(job.first_seen)), -Infinity);
      const posted = POSTED_OPTIONS.find(key => key === "45d" || newest >= context.now - POSTED[key]);
      if (posted) {
        const cutoff = context.now - POSTED[posted];
        const count = posted === "45d" ? wider.length : wider.filter(job => Date.parse(job.first_seen) >= cutoff).length;
        choices.push({ href: feedHref(filters, { posted }), label: `Search the ${POSTED_LABEL[posted]}`, count });
      }
    }
  }
  return choices;
}
