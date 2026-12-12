// Pure, in-memory equivalent of the PostgREST feed queries (applyFilters, fetchCounts, fetchDigest).
// Input is the public 45-day window ordered first_seen desc, id asc; output preserves that order.
import { CATEGORY_RULES, inferLevel, type Level } from "./classify.ts";
import { POSTED, STATES, SYNONYMS, parseSearch, type FeedContext, type FeedFilters } from "./feed.ts";
import { matchesSignals } from "./role-highlights.ts";
import type { Candidate } from "./recommendation-types.ts";

const DAY = 86_400_000;

export type FeedSelection = {
  jobs: Candidate[];
  counts: { bs: number; grad: number; newSince: number | null };
  companyCounts: Map<string, number>;
  digest: { total: number; companies: { name: string; count: number }[] };
};

export function selectFeed(
  jobs: Candidate[],
  filters: FeedFilters,
  ctx: FeedContext & { lastVisit: number | null },
): FeedSelection {
  const closed = new Set(ctx.closed ?? []);
  const now = ctx.now;
  const postedFrom = now - POSTED[filters.posted];
  const windowFrom = now - POSTED["45d"];
  const lastVisit = ctx.lastVisit || null;
  const digestSince = lastVisit ?? now - DAY;
  const top = new Set(ctx.topCompanies.map((name) => name.toLowerCase()));

  // Precompute everything that doesn't depend on the job.
  const search = parseSearch(filters.q);
  const searchTerms = search.tokens.map((token) => {
    const titles = [token, ...(Object.hasOwn(SYNONYMS, token) ? SYNONYMS[token] : [])];
    const state = Object.hasOwn(STATES, token) ? `, ${STATES[token].toLowerCase()}` : null;
    return { token, titles: titles.map((value) => value.toLowerCase()), state };
  });
  const term = filters.term || search.term;
  const loc = filters.loc.toLowerCase();
  const company = filters.company.toLowerCase();
  const cats = CATEGORY_RULES.filter((rule) => filters.cats.includes(rule.category));
  const signalsActive = Boolean(filters.pay || filters.sponsor);

  const selected: Candidate[] = [];
  const companyCounts = new Map<string, number>();
  const digestByName = new Map<string, { name: string; count: number }>();
  const counts = { bs: 0, grad: 0, newSince: lastVisit ? 0 : (null as number | null) };

  for (const job of jobs) {
    if (closed.has(job.id)) continue;
    const level: Level = inferLevel(job.title);
    const firstSeen = Date.parse(job.first_seen);
    const companyKey = job.company.toLowerCase();

    // Company counts and the digest ignore explicit filters but stay within the selected degree.
    if (level === filters.level && firstSeen >= windowFrom) {
      companyCounts.set(companyKey, (companyCounts.get(companyKey) ?? 0) + 1);
      if (firstSeen > digestSince && top.has(companyKey)) {
        const entry = digestByName.get(companyKey);
        if (entry) entry.count++;
        else digestByName.set(companyKey, { name: job.company, count: 1 });
      }
    }

    if (!(firstSeen >= postedFrom)) continue;
    if (company && companyKey !== company) continue;
    if (filters.top && !top.has(companyKey)) continue;
    if (term && !(job.terms ?? []).includes(term)) continue;
    const location = job.location.toLowerCase();
    if (loc && !location.includes(loc)) continue;
    if (filters.remote && !location.includes("remote")) continue;
    if (cats.length && !cats.some((rule) => rule.title.test(job.title) || (job.category !== null && rule.column.includes(job.category)))) continue;
    if (searchTerms.length) {
      const title = job.title.toLowerCase();
      let ok = true;
      for (const { token, titles, state } of searchTerms) {
        if (!(companyKey.includes(token) || location.includes(token) || titles.some((value) => title.includes(value)) || (state !== null && location.includes(state)))) { ok = false; break; }
      }
      if (!ok) continue;
    }
    if (signalsActive && !matchesSignals(ctx.listings?.[job.id], filters)) continue;

    counts[level]++;
    if (level === filters.level) {
      selected.push(job);
      if (lastVisit && firstSeen > lastVisit) counts.newSince!++;
    }
  }

  const companies = [...digestByName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    jobs: selected,
    counts,
    companyCounts,
    digest: { total: companies.reduce((sum, entry) => sum + entry.count, 0), companies },
  };
}
