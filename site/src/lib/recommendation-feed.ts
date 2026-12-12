import { applyFilters, type DB, type FeedContext, type FeedFilters, type FeedRow } from "./feed";
import { afterRow } from "./feed-pagination";
import { matchesSignals } from "./role-highlights";
import type { Candidate, Profile } from "./recommendation-types";
import { rankRecommendations } from "./recommendations";

// Fetch all eligible pages on the server. The browser only receives the shortlist.
export async function shortlist(db: DB, filters: FeedFilters, ctx: FeedContext, profile: Profile): Promise<FeedRow[]> {
  const candidates: Candidate[] = [];
  const closed = new Set(ctx.closed);
  const limit = 1000;
  let cursor: { id: string; firstSeen: string } | undefined;
  const active = profile.preferences.only_top_companies ? { ...filters, top: true } : filters;
  for (;;) {
    const query = applyFilters(db.from("feed_jobs").select("id,identity,company,title,location,url,source,terms,category,first_seen"),
      active, ctx, { level: filters.level });
    if (cursor) query.or(afterRow(cursor));
    const { data, error } = await query.order("first_seen", { ascending: false }).order("id").limit(limit);
    if (error) throw error;
    for (const job of data as Candidate[]) {
      if (!closed.has(job.id) && matchesSignals(ctx.listings?.[job.id], filters)) candidates.push(job);
    }
    if (data.length < limit) break;
    const last = data.at(-1);
    cursor = { id: last.id, firstSeen: last.first_seen };
  }
  return rankRecommendations(candidates, profile, ctx.now).map(({ job, reasons }) => ({
    id: job.id, company: job.company, title: job.title, location: job.location, url: job.url,
    source: job.source, terms: job.terms ?? [], category: job.category, firstSeen: job.first_seen,
    signals: ctx.listings?.[job.id], reasons, tracking: null, moreCount: 0,
  }));
}
