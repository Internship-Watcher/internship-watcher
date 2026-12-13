import type { FeedContext, FeedFilters, FeedRow } from "./feed";
import { selectFeed } from "./feed-selection";
import { publicFeed } from "./public-feed";
import type { Profile } from "./recommendation-types";
import { rankRecommendations } from "./recommendations";

export async function shortlist(filters: FeedFilters, ctx: FeedContext, profile: Profile): Promise<FeedRow[]> {
  const snapshot = await publicFeed();
  const { jobs: candidates } = selectFeed(snapshot.jobs, filters, { ...ctx, lastVisit: null });
  return rankRecommendations(candidates, profile, ctx.now).map(({ job, reasons }) => ({
    id: job.id, company: job.company, title: job.title, location: job.location, url: job.url,
    source: job.source, terms: job.terms ?? [], category: job.category, firstSeen: job.first_seen,
    dismissalKey: profile.dismissed ? job.identity : undefined,
    signals: ctx.listings?.[job.id], reasons, tracking: null, moreCount: 0,
  }));
}
