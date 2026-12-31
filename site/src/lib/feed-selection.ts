// Pure, in-memory equivalent of the PostgREST feed queries (applyFilters, fetchCounts, fetchDigest).
// Input is the public 45-day activity window ordered first_seen desc, id asc.
import { CATEGORY_RULES, graduateOnly } from "./classify.ts";
import { POSTED, searchTerms, parseSearch, type FeedContext, type FeedFilters } from "./feed.ts";
import { roleId, type RoleGroup } from "./feed-groups.ts";
import { jobKind } from "./job-kind.ts";
import { companyKey, listsTerm } from "./listing-text.ts";
import { placeMatcher } from "./places.ts";
import { matchesSignals } from "./role-highlights.ts";
import type { Candidate } from "./recommendation-types.ts";

const DAY = 86_400_000;

export type FeedSelection = {
  jobs: RoleGroup[];
  counts: { bs: number; new: number | null; newSince: number | null };
  companyCounts: Map<string, number>;
  digest: { total: number; companies: { name: string; count: number }[] };
};

// 0 is an internship only for graduate students. It is in neither tab.
const LEVEL = { bs: 1, new: 2 } as const;
type PreparedJob = ReturnType<typeof buildPreparedJob>;
const preparedJobs = new WeakMap<Candidate, PreparedJob>();
// Roles and companies are numbered once per job list, so a request can count them in arrays instead of
// looking up text for every job.
type PreparedFeed = { entries: PreparedJob[]; roles: Int32Array; roleCount: number; companies: Int32Array; companyKeys: string[]; hasNewGrad: boolean };
const preparedFeeds = new WeakMap<Candidate[], PreparedFeed>();
const roleOpenings = new WeakMap<PreparedFeed, number[][]>();

/** Positions of every opening of the roles first seen since the watch started. */
function watchCandidates(feed: PreparedFeed, since: number, level: number, companies?: Set<string>) {
  let openings = roleOpenings.get(feed);
  if (!openings) {
    openings = Array.from({ length: feed.roleCount }, () => []);
    for (let i = 0; i < feed.entries.length; i++) openings[feed.roles[i]].push(i);
    roleOpenings.set(feed, openings);
  }
  const selected: number[] = [];
  const roles = new Set<number>();
  for (let i = 0; i < feed.entries.length; i++) {
    const entry = feed.entries[i], role = feed.roles[i];
    if (entry.firstSeen < since) break;
    if (entry.level !== level || roles.has(role)
      || (companies && !companies.has(entry.company))) continue;
    roles.add(role);
    // Include older openings of a candidate role so its first match still anchors its date.
    for (const opening of openings[role]) selected.push(opening);
  }
  return selected;
}

function buildPreparedJob(job: Candidate) {
  const categories = CATEGORY_RULES.reduce((mask, rule, i) =>
    rule.title.test(job.title) || (job.category !== null && rule.column.includes(job.category)) ? mask | (1 << i) : mask, 0);
  const level = jobKind(job) === "new_grad" ? LEVEL.new : graduateOnly(job.title) ? 0 : LEVEL.bs;
  return {
    job, categories, key: roleId(job), level,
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
  const existing = preparedFeeds.get(jobs);
  if (existing) return existing;
  const entries = jobs.map(prepareJob).sort((a, b) =>
    b.firstSeen - a.firstSeen || (a.job.first_seen < b.job.first_seen ? 1 : a.job.first_seen > b.job.first_seen ? -1 : 0));
  const number = (keys: Map<string, number>, key: string) => {
    let index = keys.get(key);
    if (index === undefined) keys.set(key, index = keys.size);
    return index;
  };
  const roleKeys = new Map<string, number>(), companyKeys = new Map<string, number>();
  const roles = Int32Array.from(entries, entry => number(roleKeys, entry.key));
  const companies = Int32Array.from(entries, entry => number(companyKeys, entry.company));
  const prepared = { entries, roles, roleCount: roleKeys.size, companies, companyKeys: [...companyKeys.keys()],
    hasNewGrad: entries.some(entry => entry.level === LEVEL.new) };
  preparedFeeds.set(jobs, prepared);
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
  const term = (filters.level !== "new" && filters.term) || search.term;
  // Picking a term keeps roles that list none, since most don't. A typed season stays exact.
  const keepUnlisted = filters.level !== "new" && Boolean(filters.term) && !filters.listedTerm;
  const loc = filters.loc.toLowerCase();
  const place = placeMatcher(filters.loc);
  const company = companyKey(filters.company);
  const categories = CATEGORY_RULES.reduce((mask, rule, i) =>
    filters.cats.includes(rule.category) ? mask | (1 << i) : mask, 0);
  const signalsActive = Boolean(filters.pay || filters.sponsor);
  const recent = filters.posted !== "45d";

  const feed = prepareFeed(jobs);
  const isTop = feed.companyKeys.map(name => top.has(name));
  const chosen = new Array<RoleGroup | null | undefined>(feed.roleCount);
  const countedElsewhere = new Uint8Array(feed.roleCount);
  const companyRoles = new Uint8Array(feed.roleCount);
  const rolesByCompany = new Int32Array(feed.companyKeys.length);
  const digestByName = new Map<string, { name: string; count: number }>();
  const selected: RoleGroup[] = [];
  const counts = { bs: 0, new: 0, newSince: lastVisit ? 0 : null as number | null };
  const level = LEVEL[filters.level];
  let digestTotal = 0;

  // Walk oldest first. The first matching opening fixes the role's date and
  // counts, even for short posted windows. Later matches only add openings.
  const watched = watchSince === undefined ? null : watchCandidates(feed, watchSince, level, filters.top ? top : undefined);
  for (let i = (watched ?? feed.entries).length - 1; i >= 0; i--) {
    const at = watched ? watched[i] : i;
    const entry = feed.entries[at], role = feed.roles[at], companyIndex = feed.companies[at];
    const { job, firstSeen, company: jobCompany, location } = entry;
    if (!entry.level || !(entry.lastSeen >= windowFrom) || (closed.size && closed.has(job.id))) continue;
    const selectedLevel = entry.level === level;

    if (summarize && selectedLevel && !companyRoles[role]) {
      companyRoles[role] = 1;
      rolesByCompany[companyIndex]++;
      if (firstSeen > digestSince && isTop[companyIndex]) {
        digestTotal++;
        const existing = digestByName.get(jobCompany);
        if (existing) existing.count++;
        else digestByName.set(jobCompany, { name: job.company, count: 1 });
      }
    }

    if (company && jobCompany !== company) continue;
    if (filters.top && !isTop[companyIndex]) continue;
    if (term && entry.level !== LEVEL.new && !job.terms?.includes(term) && !(keepUnlisted && !listsTerm(job.terms))) continue;
    if (loc && !(place ? place(job.location) : location.includes(loc))) continue;
    if (filters.remote && !location.includes("remote")) continue;
    if (categories && !(categories & entry.categories)) continue;
    if (matchers.length && !matchers.every(matches => matches(entry.title, entry.companyText, location))) continue;
    if (signalsActive && !matchesSignals(ctx.listings?.[job.id], filters)) continue;

    if (summarize) {
      if (!selectedLevel && !countedElsewhere[role]) {
        countedElsewhere[role] = 1;
        if (!recent || firstSeen >= postedFrom) counts[filters.level === "new" ? "bs" : "new"]++;
      }
    }
    if (!selectedLevel) continue;

    const group = chosen[role];
    if (group === null) continue;
    if (group) {
      group.openings.push(job);
      group.id = job.id;
      group.company = job.company;
      group.title = job.title;
    } else if ((recent && firstSeen < postedFrom) || (watchSince !== undefined && firstSeen < watchSince)) {
      chosen[role] = null;
    } else {
      const added = { roleId: entry.key, id: job.id, company: job.company, title: job.title,
        first_seen: job.first_seen, firstSeenMs: firstSeen, openings: [job] };
      chosen[role] = added;
      selected.push(added);
      counts[filters.level]++;
      if (lastVisit && firstSeen > lastVisit) counts.newSince!++;
    }
  }

  selected.reverse();
  for (const role of selected) if (role.openings.length > 1) role.openings.reverse();
  const companies = [...digestByName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const companyCounts = new Map<string, number>();
  feed.companyKeys.forEach((name, index) => { if (rolesByCompany[index]) companyCounts.set(name, rolesByCompany[index]); });
  return { jobs: selected, counts: { ...counts, new: feed.hasNewGrad ? counts.new : null }, companyCounts, digest: { total: digestTotal, companies } };
}
