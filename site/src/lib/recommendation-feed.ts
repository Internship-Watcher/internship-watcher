import type { FeedContext, FeedFilters, FeedRow } from "./feed";
import { selectFeed } from "./feed-selection";
import { roleId } from "./feed-groups";
import { roleRow } from "./feed-row";
import { publicFeed } from "./public-feed";
import type { Profile } from "./recommendation-types";
import { fetchTracking } from "./feed-tracking";
import type { DB } from "./feed";
import { rankRecommendations } from "./recommendations";

export async function shortlist(filters: FeedFilters, ctx: FeedContext, profile: Profile, db: DB, userId: string): Promise<FeedRow[]> {
  const snapshot = await publicFeed();
  const { jobs } = selectFeed(snapshot.jobs, filters, { ...ctx, lastVisit: null });
  const groups = new Map(jobs.map(group => [group.roleId, group]));
  const ranked = rankRecommendations(jobs.flatMap(group => group.openings), profile, ctx.now, groups)
    .map(({ job, reasons, openings }) => ({ job, reasons, group: { ...groups.get(roleId(job))!, openings: openings! } }));
  const tracking = await fetchTracking(db, userId, ranked.flatMap(({ group }) => group.openings));
  return ranked.map(({ job, group, reasons }) => ({
    ...roleRow(group, job, ctx, tracking, 0),
    reasons, dismissalKey: profile.dismissed ? group.roleId : undefined,
  }));
}
