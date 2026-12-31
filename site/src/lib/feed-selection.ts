// Pure, in-memory equivalent of the PostgREST feed queries (applyFilters, fetchCounts, fetchDigest).
// Input is the public 45-day activity window ordered first_seen desc, id asc.
import { CATEGORY_RULES, inferLevel, isBothLevels } from "./classify.ts";
import { POSTED, searchTerms, parseSearch, type FeedContext, type FeedFilters } from "./feed.ts";
import { roleId, type RoleGroup } from "./feed-groups.ts";
import { companyKey, listsTerm } from "./listing-text.ts";
import { placeMatcher } from "./places.ts";
import { matchesSignals } from "./role-highlights.ts";
import type { Candidate } from "./recommendation-types.ts";

const DAY = 86_400_000;

export type FeedSelection = {
  jobs: RoleGroup[];
  counts: { bs: number; grad: number; newSince: number | null };
  companyCounts: Map<string, number>;
  digest: { total: number; companies: { name: string; count: number }[] };
};

const BOTH_LEVELS: ("bs" | "grad")[] = ["bs", "grad"];
type PreparedJob = ReturnType<typeof buildPreparedJob>;
const preparedJobs = new WeakMap<Candidate, PreparedJob>();
const preparedFeeds = new WeakMap<Candidate[], PreparedJob[]>();
const roleOpenings = new WeakMap<PreparedJob[], Map<string, PreparedJob[]>>();

function watchCandidates(prepared: PreparedJob[], since: number, companies?: Set<string>) {
  let openings = roleOpenings.get(prepared);
  if (!openings) {
    openings = new Map();
    for (const job of prepared) {
      const existing = openings.get(job.key);
      if (existing) existing.push(job);
      else openings.set(job.key, [job]);
    }
    roleOpenings.set(prepared, openings);
  }
  const selected: PreparedJob[] = [];
  const roles = new Set<string>();
  for (const job of prepared) {
    if (job.firstSeen < since) break;
    if (roles.has(job.key) || (companies && !companies.has(job.company))) continue;
    roles.add(job.key);
    // Include older openings of a candidate role so its first match still anchors its date.
    for (const opening of openings.get(job.key)!) selected.push(opening);
  }
  return selected;
}

function buildPreparedJob(job: Candidate) {
  const categories = CATEGORY_RULES.reduce((mask, rule, i) =>
    rule.title.test(job.title) || (job.category !== null && rule.column.includes(job.category)) ? mask | (1 << i) : mask, 0);
  return {
    job, categories, key: roleId(job), levels: isBothLevels(job.title) ? BOTH_LEVELS : [inferLevel(job.title)],
    firstSeen: Date.parse(job.first_seen), lastSeen: Date.parse(job.last_seen),
    company: companyKey(job.company), companyText: job.company.toLowerCase(), title: job.title.toLowerCase(), location: job.location.toLowerCase(),
  };
}

function prepareJob(job: Candidate) {
  const cached = preparedJobs.get(job);
  if (cached) return cached;
  const prepared = buildPreparedJob(job);
  preparedJobs.set(job, prepared);
  return prepared;
}

// The public snapshot calls this once on load. The WeakMap also supports callers
// with standalone candidate arrays without keeping expired snapshots alive.
export function prepareFeed(jobs: Candidate[]) {
  let prepared = preparedFeeds.get(jobs);
  if (!prepared) {
    prepared = jobs.map(prepareJob).sort((a, b) =>
      b.firstSeen - a.firstSeen || (a.job.first_seen < b.job.first_seen ? 1 : a.job.first_seen > b.job.first_seen ? -1 : 0));
    preparedFeeds.set(jobs, prepared);
  }
  return prepared;
}

export function selectFeed(
  jobs: Candidate[],
  filters: FeedFilters,
  ctx: FeedContext & { lastVisit: number | null },
  watchSince?: number,
): FeedSelection {
  const summarize = watchSince === undefined;
  const closed = new Set(ctx.closed ?? []);
  const now = ctx.now;
  const postedFrom = now - POSTED[filters.posted];
  const windowFrom = now - POSTED["45d"];
  const lastVisit = ctx.lastVisit || null;
  const digestSince = lastVisit ?? now - DAY;
  const top = new Set(ctx.topCompanies.map(companyKey));

  // Precompute everything that doesn't depend on the job.
  const search = parseSearch(filters.q);
  const matchers = searchTerms(search.tokens).map(({ token, titles, city, state }) => {
    const exact = titles.length || city ? new RegExp(`(?<![\\p{L}\\p{N}])${token}(?![\\p{L}\\p{N}])`, "u") : null;
    const matches = (text: string) => exact ? exact.test(text) : text.includes(token);
    // ", ca" must end there, so it can't match ", Canada".
    const region = state ? new RegExp(`,\\s*${state.toLowerCase()}(?![\\p{L}\\p{N}])`, "u") : null;
    return (title: string, company: string, location: string) => {
      if (city) return matches(location) || matches(title) || matches(company) || (token === "nyc"
        ? /\bnew york(?: city\b|,\s*ny\b|,\s*new york\b)/.test(location)
        : location.includes(city.toLowerCase()));
      return matches(title) || matches(company) || matches(location)
        || titles.some(alias => title.includes(alias)) || (region?.test(location) ?? false);
    };
  });
  const term = filters.term || search.term;
  // Picking a term keeps roles that list none, since most don't. A typed season stays exact.
  const keepUnlisted = Boolean(filters.term) && !filters.listedTerm;
  const loc = filters.loc.toLowerCase();
  const place = placeMatcher(filters.loc);
  const company = companyKey(filters.company);
  const categories = CATEGORY_RULES.reduce((mask, rule, i) =>
    filters.cats.includes(rule.category) ? mask | (1 << i) : mask, 0);
  const signalsActive = Boolean(filters.pay || filters.sponsor);
  const recent = filters.posted !== "45d";

  const chosen = new Map<string, RoleGroup | null>();
  const otherLevel = new Set<string>();
  const companyRoles = new Set<string>();
  const companyCounts = new Map<string, number>();
  const digestByName = new Map<string, { name: string; count: number }>();
  const selected: RoleGroup[] = [];
  const counts = { bs: 0, grad: 0, newSince: lastVisit ? 0 : null as number | null };
  let digestTotal = 0;

  // Walk oldest first. The first matching opening fixes the role's date and
  // counts, even for short posted windows. Later matches only add openings.
  const all = prepareFeed(jobs);
  const prepared = watchSince === undefined ? all : watchCandidates(all, watchSince, filters.top ? top : undefined);
  for (let i = prepared.length - 1; i >= 0; i--) {
    const entry = prepared[i];
    const { job, key, firstSeen, company: jobCompany, location } = entry;
    if (!(entry.lastSeen >= windowFrom) || closed.has(job.id)) continue;
    const level = filters.level !== "new" && entry.levels.includes(filters.level) ? filters.level : null;

    if (summarize && level && !companyRoles.has(key)) {
      companyRoles.add(key);
      companyCounts.set(jobCompany, (companyCounts.get(jobCompany) ?? 0) + 1);
      if (firstSeen > digestSince && top.has(jobCompany)) {
        digestTotal++;
        const existing = digestByName.get(jobCompany);
        if (existing) existing.count++;
        else digestByName.set(jobCompany, { name: job.company, count: 1 });
      }
    }

    if (company && jobCompany !== company) continue;
    if (filters.top && !top.has(jobCompany)) continue;
    if (term && !job.terms?.includes(term) && !(keepUnlisted && !listsTerm(job.terms))) continue;
    if (loc && !(place ? place(job.location) : location.includes(loc))) continue;
    if (filters.remote && !location.includes("remote")) continue;
    if (categories && !(categories & entry.categories)) continue;
    if (matchers.length && !matchers.every(matches => matches(entry.title, entry.companyText, location))) continue;
    if (signalsActive && !matchesSignals(ctx.listings?.[job.id], filters)) continue;

    if (summarize) {
      for (const other of entry.levels) {
        if (other === level || otherLevel.has(other + key)) continue;
        otherLevel.add(other + key);
        if (!recent || firstSeen >= postedFrom) counts[other]++;
      }
    }
    if (!level) continue;

    const group = chosen.get(key);
    if (group === null) continue;
    if (group) {
      group.openings.push(job);
      group.id = job.id;
      group.company = job.company;
      group.title = job.title;
    } else if ((recent && firstSeen < postedFrom) || (watchSince !== undefined && firstSeen < watchSince)) {
      chosen.set(key, null);
    } else {
      const role = { roleId: key, id: job.id, company: job.company, title: job.title,
        first_seen: job.first_seen, firstSeenMs: firstSeen, openings: [job] };
      chosen.set(key, role);
      selected.push(role);
      counts[level]++;
      if (lastVisit && firstSeen > lastVisit) counts.newSince!++;
    }
  }

  selected.reverse();
  for (const role of selected) if (role.openings.length > 1) role.openings.reverse();
  const companies = [...digestByName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { jobs: selected, counts, companyCounts, digest: { total: digestTotal, companies } };
}
