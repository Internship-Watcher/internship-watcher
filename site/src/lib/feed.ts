// Shared URL state and search vocabulary for the feed and its controls.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { CATEGORIES, isCategory, type Category, type Level } from "./classify.ts";
import type { Tracking } from "./feed-tracking";
import type { SignalFilters, ListingSignals } from "./role-highlights";
import { sanitizeSearch } from "./utils.ts";

export type DB = SupabaseClient<Database>;

export const POSTED = { "1h": 3_600_000, "24h": 86_400_000, "3d": 3 * 86_400_000, "7d": 7 * 86_400_000, "45d": 45 * 86_400_000 } as const;
export type Posted = keyof typeof POSTED;
export const POSTED_OPTIONS = Object.keys(POSTED) as Posted[];
export const POSTED_LABEL: Record<Posted, string> = { "1h": "last hour", "24h": "last 24 hours", "3d": "last 3 days", "7d": "last 7 days", "45d": "last 45 days" };
export const TERM_OPTIONS = ["Summer 2027", "Fall 2027", "Spring 2027", "Winter 2027", "Summer 2028", "Spring 2028", "Winter 2028"];


export type FeedFilters = SignalFilters & { forYou: boolean; q: string; level: Level; cats: Category[]; posted: Posted; term: string; listedTerm: boolean; loc: string; remote: boolean; top: boolean; company: string };
export const DEFAULT_FILTERS: FeedFilters = { forYou: false, pay: false, sponsor: "", q: "", level: "bs", cats: [], posted: "45d", term: "", listedTerm: false, loc: "", remote: false, top: false, company: "" };

type Params = Record<string, string | string[] | undefined>;
// A repeated key reads the same from a server render's object and a URL's params.
function all(params: Params | URLSearchParams, key: string) {
  if (params instanceof URLSearchParams) return params.getAll(key);
  return [params[key] ?? []].flat();
}

function one(params: Params | URLSearchParams, key: string) {
  return all(params, key)[0] ?? "";
}

function cleanText(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().replace(/\s+/g, " ");
}

export function parseFilters(params: Params | URLSearchParams): FeedFilters {
  const sponsor = one(params, "sponsor");
  const posted = one(params, "posted");
  const term = one(params, "term").trim();
  const level = one(params, "level");
  return {
    forYou: one(params, "view") === "for-you",
    pay: one(params, "pay") === "1",
    sponsor: sponsor === "mentioned" || sponsor === "welcome" ? sponsor : "",
    q: sanitizeSearch(one(params, "q")).slice(0, 120),
    level: level === "new" ? level : "bs",
    cats: [...new Set(all(params, "cat").join(",").split(",").map((value) => value.trim()).filter(isCategory))],
    posted: Object.hasOwn(POSTED, posted) ? (posted as Posted) : "45d",
    term: level !== "new" && TERM_OPTIONS.includes(term) ? term : "",
    listedTerm: level !== "new" && TERM_OPTIONS.includes(term) && one(params, "listed") === "1",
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
  if (f.level !== "bs") params.set("level", f.level);
  if (f.cats.length) params.set("cat", CATEGORIES.filter((c) => f.cats.includes(c)).join(","));
  if (f.posted !== "45d") params.set("posted", f.posted);
  if (f.level !== "new" && f.term) {
    params.set("term", f.term);
    if (f.listedTerm) params.set("listed", "1");
  }
  if (f.loc) params.set("loc", f.loc);
  if (f.remote) params.set("remote", "1");
  if (f.top) params.set("top", "1");
  if (f.company) params.set("company", f.company);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

export function hasActiveFilters(f: FeedFilters) {
  return Boolean(f.pay || f.sponsor || f.q || f.cats.length || f.posted !== "45d" || (f.level !== "new" && f.term) || f.loc || f.remote || f.top || f.company);
}

// ---------- Search parsing ----------

const STOP_WORDS = new Set(["intern", "interns", "internship", "internships", "role", "roles", "job", "jobs", "position", "positions", "and", "or", "the", "for", "in", "at", "of"]);
const roleAliases: Record<string, string[]> = {
  ml: ["machine learning"], ai: ["artificial intelligence", "machine learning"],
  swe: ["software"], sde: ["software"], pm: ["product manager", "product management"], quant: ["quantitative", "trading"],
};
const cityAliases: Record<string, string> = { nyc: "New York City", sf: "San Francisco" };

// Shared by the results summary and server matcher. Only predefined aliases become regexes.
export function searchTerms(tokens: string[]) {
  const terms = [];
  for (let i = 0; i < tokens.length; i++) {
    // Pair up two-word state names, but leave city searches ("New York City") as separate words.
    const pair = `${tokens[i]} ${tokens[i + 1]}`;
    const token = Object.hasOwn(STATES, pair) && tokens[i + 2] !== "city" ? pair : tokens[i];
    if (token === pair) i++;
    const titles = Object.hasOwn(roleAliases, token) ? roleAliases[token] : [];
    const city = Object.hasOwn(cityAliases, token) ? cityAliases[token] : null;
    const state = Object.hasOwn(STATES, token) ? STATES[token] : null;
    terms.push({ token, titles, city, state });
  }
  return terms;
}
export const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", wisconsin: "WI", wyoming: "WY",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", "west virginia": "WV",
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

export type FeedContext = { listings?: Record<string, ListingSignals>; closed?: string[]; now: number; topCompanies: string[] };

export type FeedOpening = {
  id: string; location: string; url: string; firstSeen: string;
  tracking: Tracking | "unavailable" | null;
};

export type FeedRow = FeedOpening & {
  roleId: string; openings: FeedOpening[];
  company: string; title: string; source: string; terms: string[]; category: string | null;
  reasons?: string[];
  dismissalKey?: string;
  signals?: ListingSignals;
  moreCount: number;
};

export type DigestEntry = { name: string; count: number };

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
