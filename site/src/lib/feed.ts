// Feed queries shared by the server page (first page) and the client (Load more), so both
// always apply exactly the same filters.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { CATEGORIES, CATEGORY_RULES, GRAD_TITLE_SQL, isCategory, type Category, type Level } from "@/lib/classify";
import { fetchTracking, type Tracking } from "./feed-tracking";
import { afterRow, pageWindow } from "./feed-pagination";
import { matchesSignals, type SignalFilters, type ListingSignals } from "./role-highlights";
import { PAGE_SIZE, sanitizeSearch } from "@/lib/utils";

export type DB = SupabaseClient<Database>;

export const POSTED = { "1h": 3_600_000, "24h": 86_400_000, "3d": 3 * 86_400_000, "7d": 7 * 86_400_000, "45d": 45 * 86_400_000 } as const;
export type Posted = keyof typeof POSTED;
export const POSTED_OPTIONS = Object.keys(POSTED) as Posted[];
export const POSTED_LABEL: Record<Posted, string> = { "1h": "last hour", "24h": "last 24 hours", "3d": "last 3 days", "7d": "last 7 days", "45d": "last 45 days" };
export const TERM_OPTIONS = ["Summer 2027", "Fall 2027", "Spring 2027", "Winter 2027"];


export type FeedFilters = SignalFilters & { forYou: boolean; q: string; level: Level; cats: Category[]; posted: Posted; term: string; loc: string; remote: boolean; top: boolean; company: string };
export const DEFAULT_FILTERS: FeedFilters = { forYou: false, pay: false, sponsor: "", q: "", level: "bs", cats: [], posted: "45d", term: "", loc: "", remote: false, top: false, company: "" };

type Params = Record<string, string | string[] | undefined>;
function one(params: Params, key: string) {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

// loc and company only reach single-column ilike filters (wildcards escaped), never or(), so punctuation such as
// "Austin, TX" or "O'Reilly" is kept; only control characters are dropped.
function cleanText(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().replace(/\s+/g, " ");
}

export function parseFilters(params: Params): FeedFilters {
  const sponsor = one(params, "sponsor");
  const posted = one(params, "posted");
  const term = one(params, "term").trim();
  return {
    forYou: one(params, "view") === "for-you",
    pay: one(params, "pay") === "1",
    sponsor: sponsor === "mentioned" || sponsor === "welcome" ? sponsor : "",
    q: sanitizeSearch(one(params, "q")).slice(0, 120),
    level: one(params, "level") === "grad" ? "grad" : "bs",
    cats: [...new Set(one(params, "cat").split(",").map((value) => value.trim()).filter(isCategory))],
    posted: Object.hasOwn(POSTED, posted) ? (posted as Posted) : "45d",
    term: TERM_OPTIONS.includes(term) ? term : "",
    loc: cleanText(one(params, "loc")).slice(0, 80),
    remote: one(params, "remote") === "1",
    top: one(params, "top") === "1",
    company: cleanText(one(params, "company")).slice(0, 200),
  };
}

export function feedHref(filters: FeedFilters, patch: Partial<FeedFilters> = {}) {
  const f = { ...filters, ...patch };
  const params = new URLSearchParams();
  if (f.forYou) params.set("view", "for-you");
  if (f.pay) params.set("pay", "1");
  if (f.sponsor) params.set("sponsor", f.sponsor);
  if (f.q) params.set("q", f.q);
  if (f.level === "grad") params.set("level", "grad");
  if (f.cats.length) params.set("cat", CATEGORIES.filter((c) => f.cats.includes(c)).join(","));
  if (f.posted !== "45d") params.set("posted", f.posted);
  if (f.term) params.set("term", f.term);
  if (f.loc) params.set("loc", f.loc);
  if (f.remote) params.set("remote", "1");
  if (f.top) params.set("top", "1");
  if (f.company) params.set("company", f.company);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

export function hasActiveFilters(f: FeedFilters) {
  return Boolean(f.pay || f.sponsor || f.q || f.cats.length || f.posted !== "45d" || f.term || f.loc || f.remote || f.top || f.company);
}

// ---------- Search parsing ----------

const STOP_WORDS = new Set(["intern", "interns", "internship", "internships", "role", "roles", "job", "jobs", "position", "positions", "and", "or", "the", "for", "in", "at", "of"]);
const SYNONYMS: Record<string, string[]> = { ml: ["machine learning"], ai: ["artificial intelligence", "machine learning"], swe: ["software"], sde: ["software"], pm: ["product manag"], quant: ["quantitative", "trading"] };
const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", wisconsin: "WI", wyoming: "WY",
};

export function parseSearch(q: string) {
  let rest = q;
  let term: string | null = null;
  const season = /\b(summer|fall|spring|winter)\s+(20\d\d)\b/i.exec(rest);
  if (season) {
    term = `${season[1][0].toUpperCase()}${season[1].slice(1).toLowerCase()} ${season[2]}`;
    rest = rest.replace(season[0], " ");
  }
  const tokens = [...new Set(rest.toLowerCase().replace(/[\\:"]/g, " ").split(/\s+/).filter((token) => token && !STOP_WORDS.has(token)))].slice(0, 6);
  return { tokens, term };
}

// ---------- Filter application ----------

/** PostgREST array literal of LIKE patterns: matched case-insensitively, wildcards escaped. */
function likeArray(values: string[]) {
  return `{${values.map((value) => `"${value.replace(/[\\%_]/g, "\\$&").replace(/["\\]/g, "\\$&")}"`).join(",")}}`;
}
function likeEscape(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function categoryFilter(cats: Category[]) {
  const parts: string[] = [];
  for (const rule of CATEGORY_RULES) {
    if (!cats.includes(rule.category)) continue;
    if (rule.sql.length) parts.push(`title.imatch."${rule.sql.join("|")}"`);
    if (rule.sqlExact?.length) parts.push(`title.match."${rule.sqlExact.join("|")}"`);
    if (rule.column.length) parts.push(`category.in.(${rule.column.map((value) => `"${value}"`).join(",")})`);
  }
  return parts.join(",");
}

export type FeedContext = { matchIds?: string[]; listings?: Record<string, ListingSignals>; closed?: string[]; now: number; topCompanies: string[] };

// The query builder's generic types don't survive being passed around; the filters below only use
// methods every PostgREST filter builder has.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Builder = any;

export function applyFilters(query: Builder, f: FeedFilters, ctx: FeedContext, opts: { level: Level | null; since?: number }): Builder {
  let q = query.gte("first_seen", new Date(ctx.now - POSTED[f.posted]).toISOString());
  if (opts.since) q = q.gt("first_seen", new Date(opts.since).toISOString());
  if (opts.level === "grad") q = q.filter("title", "imatch", GRAD_TITLE_SQL);
  if (opts.level === "bs") q = q.not("title", "imatch", GRAD_TITLE_SQL);
  const search = parseSearch(f.q);
  for (const token of search.tokens) {
    const ors = [`company.ilike."*${token}*"`, `title.ilike."*${token}*"`, `location.ilike."*${token}*"`];
    if (Object.hasOwn(SYNONYMS, token)) for (const synonym of SYNONYMS[token]) ors.push(`title.ilike."*${synonym}*"`);
    if (Object.hasOwn(STATES, token)) ors.push(`location.ilike."*, ${STATES[token]}*"`);
    q = q.or(ors.join(","));
  }
  const term = f.term || search.term;
  if (term) q = q.contains("terms", [term]);
  if (f.loc) q = q.ilike("location", `%${likeEscape(f.loc)}%`);
  if (f.remote) q = q.ilike("location", "%remote%");
  if (f.cats.length) q = q.or(categoryFilter(f.cats));
  if (f.top) q = ctx.topCompanies.length ? q.filter("company", "ilike(any)", likeArray(ctx.topCompanies)) : q.eq("id", "");
  if (f.company) q = q.ilike("company", likeEscape(f.company));
  return q;
}

// ---------- Queries ----------

export type FeedRow = {
  id: string; company: string; title: string; location: string; url: string; source: string; terms: string[]; category: string | null; firstSeen: string;
  reasons?: string[];
  signals?: ListingSignals;
  tracking: Tracking | "unavailable" | null; moreCount: number;
};

type FeedJob = Database["public"]["Views"]["feed_jobs"]["Row"];

export async function fetchFeedPage(supabase: DB, f: FeedFilters, ctx: FeedContext & { userId: string | null; after?: FeedRow }) {
  const closed = new Set(ctx.closed ?? []);
  const makeQuery = () => applyFilters(supabase.from("feed_jobs").select("id,identity,company,title,location,url,source,terms,category,first_seen"), f, ctx, { level: f.level });
  let jobs: FeedJob[] = [];
  let hasMore = false;
  if (f.pay || f.sponsor) {
    // Only send one ordered window to PostgREST, even for thousands of matches.
    const ids = (ctx.matchIds ?? []).filter((id) => !closed.has(id));
    const offset = ctx.after ? ids.indexOf(ctx.after.id) + 1 : 0;
    if (!ids.length || (ctx.after && !offset)) return { rows: [], hasMore: false, error: null };
    const selected = ids.slice(offset, offset + PAGE_SIZE + 1);
    const result = await makeQuery().in("id", selected).order("first_seen", { ascending: false }).order("id", { ascending: true }).limit(PAGE_SIZE + 1);
    if (result.error) {
      console.error("feed query failed", result.error);
      return { rows: [] as FeedRow[], hasMore: false, error: "We couldn’t load the job feed. Please try again." };
    }
    ({ items: jobs, hasMore } = pageWindow(result.data as FeedJob[], PAGE_SIZE));
  } else {
    let cursor: { id: string; firstSeen: string } | undefined = ctx.after;
    const batchSize = Math.min(100, PAGE_SIZE + 1 + closed.size);
    for (;;) {
      let pageQuery = makeQuery();
      if (cursor) pageQuery = pageQuery.or(afterRow(cursor));
      const result = await pageQuery.order("first_seen", { ascending: false }).order("id", { ascending: true }).limit(batchSize);
      if (result.error) {
        console.error("feed query failed", result.error);
        return { rows: [] as FeedRow[], hasMore: false, error: "We couldn’t load the job feed. Please try again." };
      }
      const batch = result.data as FeedJob[];
      jobs.push(...batch.filter((job) => !closed.has(job.id)));
      if (jobs.length > PAGE_SIZE) { jobs = jobs.slice(0, PAGE_SIZE + 1); hasMore = true; break; }
      if (batch.length < batchSize) break;
      const last = batch.at(-1)!;
      cursor = { id: last.id, firstSeen: last.first_seen };
    }
    ({ items: jobs, hasMore } = pageWindow(jobs, PAGE_SIZE));
  }
  const companies = [...new Set(jobs.map((job) => job.company))];
  const [statusResult, moreResult] = await Promise.all([
    fetchTracking(supabase, ctx.userId, jobs.map((job) => job.identity)),
    companies.length
      ? applyFilters(supabase.from("feed_jobs").select("id,company"), DEFAULT_FILTERS, ctx, { level: f.level }).filter("company", "ilike(any)", likeArray(companies)).limit(5000)
      : Promise.resolve(null),
  ]);
  if (statusResult.error) console.error("status query failed", statusResult.error);
  const perCompany = new Map<string, number>();
  if (moreResult?.error) console.error("company count query failed", moreResult.error);
  else if (moreResult) for (const row of moreResult.data as { id: string; company: string }[]) if (!closed.has(row.id)) perCompany.set(row.company.toLowerCase(), (perCompany.get(row.company.toLowerCase()) ?? 0) + 1);
  const rows: FeedRow[] = jobs.map((job) => ({
    signals: ctx.listings?.[job.id],
    id: job.id, company: job.company, title: job.title, location: job.location, url: job.url, source: job.source, terms: job.terms ?? [], category: job.category, firstSeen: job.first_seen,
    tracking: statusResult.error ? "unavailable" : statusResult.tracked.get(job.identity) ?? null,
    moreCount: Math.max(0, (perCompany.get(job.company.toLowerCase()) ?? 1) - 1),
  }));
  return { rows, hasMore, error: null as string | null };
}

async function count(query: Builder) {
  const result = await query;
  if (result.error) { console.error("count query failed", result.error); return null; }
  return result.count as number | null;
}

export async function fetchCounts(supabase: DB, f: FeedFilters, ctx: FeedContext & { lastVisit: number | null }) {
  const head = () => supabase.from("feed_jobs").select("id", { count: "exact", head: true });
  if (ctx.closed?.length) {
    // Only scan IDs for the two sources that publish explicit status flags.
    // Counts for all other sources stay on the database.
    const closed = new Set(ctx.closed);
    const sources = ["simplify", "vanshb03"];
    async function scan(level: Level) {
      let total = 0, fresh = 0;
      let cursor: { id: string; firstSeen: string } | undefined;
      for (;;) {
        const query = applyFilters(supabase.from("feed_jobs").select("id,first_seen"), f, ctx, { level })
          .in("source", sources);
        if (cursor) query.or(afterRow(cursor));
        const result = await query.order("first_seen", { ascending: false }).order("id").limit(1000);
        if (result.error) { console.error("count scan failed", result.error); return null; }
        for (const row of result.data) {
          if (closed.has(row.id)) continue;
          total++;
          if (ctx.lastVisit && Date.parse(row.first_seen) > ctx.lastVisit) fresh++;
        }
        if (result.data.length < 1000) return { total, fresh };
        const last = result.data.at(-1)!;
        cursor = { id: last.id, firstSeen: last.first_seen };
      }
    }
    const other = (level: Level, since?: number) =>
      count(applyFilters(head(), f, ctx, { level, since }).not("source", "in", "(" + sources.join(",") + ")"));
    const [bs, grad, fresh, bsScan, gradScan] = await Promise.all([
      other("bs"), other("grad"), ctx.lastVisit ? other(f.level, ctx.lastVisit) : null,
      scan("bs"), scan("grad"),
    ]);
    const selected = f.level === "bs" ? bsScan : gradScan;
    return {
      bs: bsScan && bs !== null ? bs + bsScan.total : null,
      grad: gradScan && grad !== null ? grad + gradScan.total : null,
      newSince: selected && fresh !== null ? fresh + selected.fresh : null,
    };
  }
  const [bs, grad, fresh] = await Promise.all([
    count(applyFilters(head(), f, ctx, { level: "bs" })),
    count(applyFilters(head(), f, ctx, { level: "grad" })),
    ctx.lastVisit ? count(applyFilters(head(), f, ctx, { level: f.level, since: ctx.lastVisit })) : Promise.resolve(null),
  ]);
  return { bs, grad, newSince: fresh };
}

export type DigestEntry = { name: string; count: number };

/** New roles at the viewer's companies since their last visit (or the last 24 hours). */
export async function fetchDigest(supabase: DB, ctx: FeedContext & { since: number; level: Level }) {
  if (!ctx.topCompanies.length) return { total: 0, companies: [] as DigestEntry[] };
  const result = await applyFilters(supabase.from("feed_jobs").select("id,company"), DEFAULT_FILTERS, ctx, { level: ctx.level, since: ctx.since })
    .filter("company", "ilike(any)", likeArray(ctx.topCompanies)).limit(2000);
  if (result.error) { console.error("digest query failed", result.error); return { total: 0, companies: [] as DigestEntry[] }; }
  const byName = new Map<string, DigestEntry>();
  const closed = new Set(ctx.closed ?? []);
  for (const row of result.data) {
    if (closed.has(row.id)) continue;
    const key = row.company.toLowerCase();
    const entry = byName.get(key) ?? { name: row.company, count: 0 };
    entry.count += 1;
    byName.set(key, entry);
  }
  const companies = [...byName.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { total: companies.reduce((sum, company) => sum + company.count, 0), companies };
}

/** Prefer a capitalised spelling when the same company appears in several cases ("airbnb" / "Airbnb"). */
export function dedupeCompanies(names: string[]) {
  const byKey = new Map<string, string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const current = byKey.get(key);
    if (!current || (current === current.toLowerCase() && name !== name.toLowerCase())) byKey.set(key, name);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

export async function fetchTopCompanies(supabase: DB, userId: string | null, strict = false) {
  if (userId) {
    const result = await supabase.from("user_top_companies").select("company").eq("user_id", userId).limit(2000);
    if (result.error && strict) throw result.error;
    if (result.error) { console.error("top companies query failed", result.error); return []; }
    return dedupeCompanies(result.data.map((row) => row.company));
  }
  const result = await supabase.from("default_top_companies").select("name").limit(2000);
  if (result.error) { console.error("default companies query failed", result.error); return []; }
  return dedupeCompanies(result.data.map((row) => row.name));
}

// Intersect on the server before paging. Keep the database's order, degree
// rules and search predicates, and transfer only IDs and timestamps here.
export async function indexedFeed(db: DB, f: FeedFilters, ctx: FeedContext & { lastVisit: number | null }) {
  // Small matches fit in one URL. For larger sets use ordered keyset scans
  // instead of sending an unbounded IN expression to PostgREST.
  const closed = new Set(ctx.closed ?? []);
  const candidates = Object.entries(ctx.listings ?? {})
    .filter(([id, signals]) => !closed.has(id) && matchesSignals(signals, f)).map(([id]) => id);
  const small = encodeURIComponent(candidates.join(",")).length <= 4500;
  async function scan(level: Level) {
    const ids: string[] = [];
    let fresh = 0;
    if (!candidates.length) return { ids, fresh };
    let cursor: { id: string; firstSeen: string } | undefined;
    for (;;) {
      const query = applyFilters(db.from("feed_jobs").select("id,first_seen"), f, ctx, { level });
      if (small) query.in("id", candidates);
      if (cursor) query.or(afterRow(cursor));
      const { data, error } = await query.order("first_seen", { ascending: false }).order("id").limit(1000);
      if (error) throw error;
      for (const row of data) {
        if (closed.has(row.id) || !matchesSignals(ctx.listings?.[row.id], f)) continue;
        ids.push(row.id);
        if (ctx.lastVisit && Date.parse(row.first_seen) > ctx.lastVisit) fresh++;
      }
      if (data.length < 1000) return { ids, fresh };
      const last = data.at(-1);
      cursor = { id: last.id, firstSeen: last.first_seen };
    }
  }
  const [bs, grad] = await Promise.all([scan("bs"), scan("grad")]);
  const selected = f.level === "bs" ? bs : grad;
  return {
    matchIds: selected.ids,
    counts: { bs: bs.ids.length, grad: grad.ids.length, newSince: ctx.lastVisit ? selected.fresh : null },
  };
}
