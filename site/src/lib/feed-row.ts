import { jobKind, trackingIdentity } from "./job-kind.ts";
import type { FeedRow } from "./feed";
import type { Tracking } from "./feed-tracking";
import type { RoleGroup } from "./feed-groups";
import type { Candidate } from "./recommendation-types";

export function roleRow(group: RoleGroup, job: Candidate, context: { listings?: Record<string, FeedRow["signals"]> },
  tracking: { tracked: Map<string, Tracking>; error: unknown }, moreCount: number): FeedRow {
  const opening = (candidate: Candidate) => ({
    id: candidate.id, location: candidate.location, url: candidate.url, firstSeen: candidate.first_seen,
    tracking: tracking.error ? "unavailable" as const : tracking.tracked.get(trackingIdentity(candidate.identity, jobKind(candidate))) ?? null,
  });
  return {
    ...opening(job), roleId: group.roleId, openings: group.openings.map(opening), firstSeen: group.first_seen,
    company: job.company, title: job.title, source: job.source, terms: job.terms ?? [], category: job.category,
    signals: context.listings?.[job.id], moreCount,
  };
}
