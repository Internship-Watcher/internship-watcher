import type { FeedContext, FeedFilters, FeedRow } from "./feed";
import { selectFeed } from "./feed-selection";
import { roleId } from "./feed-groups";
import { roleRow } from "./feed-row";
import type { Candidate, Profile } from "./recommendation-types";
import { fetchTracking } from "./feed-tracking";
import type { DB } from "./feed";
import { rankRecommendations } from "./recommendations";

export async function shortlist(candidates: Candidate[], filters: FeedFilters, ctx: FeedContext, profile: Profile, db: DB, userId: string): Promise<FeedRow[]> {
  const { jobs } = selectFeed(candidates, filters, { ...ctx, lastVisit: null });
  const groups = new Map(jobs.map(group => [group.roleId, group]));
  const ranked = rankRecommendations(jobs.flatMap(group => group.openings), profile, ctx.now, groups)
    .map(({ job, reasons, openings }) => ({ job, reasons, group: { ...groups.get(roleId(job))!, openings: openings! } }));
  const tracking = await fetchTracking(db, userId, ranked.flatMap(({ group }) => group.openings));
  return ranked.map(({ job, group, reasons }) => ({
    ...roleRow(group, job, ctx, tracking, 0),
    reasons, dismissalKey: profile.dismissed ? group.roleId : undefined,
  }));
}
