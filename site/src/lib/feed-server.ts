import { loadDismissals } from "./dismissals";
import { loadProfile } from "./recommendation-profile";
import { hasPreferences } from "./recommendations";
import { shortlist } from "./recommendation-feed";
import { hasActiveFilters, dedupeCompanies, type DB, type FeedFilters, type FeedRow } from "./feed";
import { feedAlternatives } from "./feed-alternatives";
import { selectFeed } from "./feed-selection";
import { pageRoles, pageWindow, type Cursor, type RolePageRequest } from "./feed-pagination";
import { fetchTracking } from "./feed-tracking";
import { readFeedIndex } from "./posting-index";
import { reopenSeen } from "./listing-status";
import { publicFeed, publicFeedLoadedAt } from "./public-feed";
import { companyKey } from "./listing-text";
import { roleRow } from "./feed-row";
import { PAGE_SIZE } from "./utils";

export async function userCompanies(db: DB, userId: string) {
  const { data, error } = await db.from("user_top_company_overrides").select("company").eq("user_id", userId).eq("action", "add").limit(1000);
  if (error) throw error;
  return dedupeCompanies(data.map(row => row.company));
}

// Public data is shared. Personal lists, filters, tracker state and counts live only for this request.
export async function latestPage(db: DB, filters: FeedFilters, userId: string | null, now: number,
  lastVisit: number | null, after?: Cursor | RolePageRequest) {
  const [snapshot, status, personal] = await Promise.all([
    publicFeed(), readFeedIndex(now), userId ? userCompanies(db, userId) : null,
  ]);
  const { index, closed } = reopenSeen(status, snapshot.jobs);
  const topCompanies = personal ?? snapshot.companies;
  const context = { now, topCompanies, closed, listings: index?.jobs, lastVisit };
  const { jobs, counts, companyCounts, digest } = selectFeed(snapshot.jobs, filters, context);
  const alternatives = !after && !jobs.length ? feedAlternatives(counts, snapshot.jobs, filters, context) : [];
  const page = after && "before" in after
    ? pageRoles(jobs, after, PAGE_SIZE)
    : { ...pageWindow(jobs, PAGE_SIZE, after), cursor: null };
  const tracking = await fetchTracking(db, userId, page.items.flatMap(group => group.openings));
  const rows = page.items.map(group => roleRow(group, group.openings[0], context, tracking,
    Math.max(0, (companyCounts.get(companyKey(group.company)) ?? 1) - 1)));
  return { rows, hasMore: page.hasMore, cursor: page.cursor, counts, alternatives, digest: hasActiveFilters(filters) ? null : digest,
    topCompanies, coverage: coverage(index), updatedAt: publicFeedLoadedAt() };
}

function coverage(index: { checked: number; total: number } | null) {
  return index && { checked: index.checked, total: index.total };
}

export async function feedPage(db: DB, filters: FeedFilters, userId: string | null, lastVisit: number | null) {
  const now = Date.now();
  const base = { filters, userId, lastVisit, now };
  if (!filters.forYou) return { ...base, ...await latestPage(db, filters, userId, now, lastVisit), state: "latest" as const };

  const empty = {
    ...base, rows: [] as FeedRow[], hasMore: false, topCompanies: [] as string[],
    counts: { bs: null, grad: null, newSince: null }, digest: null, coverage: null, topOnly: false, updatedAt: null as number | null,
  };
  if (!userId) return { ...empty, state: "signed-out" as const };
  const [topCompanies, status, snapshot, profile, dismissed] = await Promise.all([
    userCompanies(db, userId), readFeedIndex(now), publicFeed(), loadProfile(db, userId, []), loadDismissals(db, userId),
  ]);
  const { index, closed } = reopenSeen(status, snapshot.jobs);
  if (dismissed) profile.dismissed = dismissed;
  profile.topCompanies = topCompanies;
  if (!hasPreferences(profile)) return { ...empty, state: "setup" as const };
  const rows = await shortlist(filters, { now, closed, topCompanies, listings: index?.jobs }, profile, db, userId);
  return { ...empty, rows, coverage: coverage(index), topCompanies, topOnly: profile.preferences.only_top_companies && topCompanies.length > 0,
    state: rows.length ? "ready" as const : "empty" as const };
}

export type FeedPage = Awaited<ReturnType<typeof feedPage>>;

export function visitTime(raw: string | undefined) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= Date.now() ? value : null;
}
