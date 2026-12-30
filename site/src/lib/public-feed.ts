import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import { prepareFeed } from "./feed-selection.ts";
import { cleanListing } from "./listing-text.ts";
import type { Candidate } from "./recommendation-types";

export type PublicFeedSnapshot = { jobs: Candidate[]; companies: string[] };

const FRESH_MS = 60_000;
const MAX_STALE_MS = 5 * 60_000;
const RETRY_COOLDOWN_MS = 10_000;
const PAGE_SIZE = 1000;
const JOB_COLUMNS = "id,identity,company,title,location,url,source,terms,category,first_seen,last_seen,member_identities,member_role_labels";

type Loader = () => Promise<PublicFeedSnapshot>;

/** A small process-local cache, separated from loading to make expiry behavior testable. */
export function createPublicFeedCache(load: Loader, now: () => number = Date.now) {
  let snapshot: PublicFeedSnapshot | undefined;
  let loadedAt = 0;
  let inFlight: Promise<PublicFeedSnapshot> | undefined;
  let lastError: unknown;
  let retryAt = 0;

  const refresh = () => {
    if (inFlight) return inFlight;
    if (now() < retryAt) return Promise.reject(lastError ?? new Error("Public feed refresh is cooling down"));
    const request = load().then((next) => {
      // An empty refresh over good data means a broken upstream, not 45 quiet days: keep serving what we have.
      if (snapshot?.jobs.length && !next.jobs.length) throw new Error("Public feed refresh returned no jobs");
      snapshot = next;
      loadedAt = now();
      lastError = undefined;
      retryAt = 0;
      return next;
    }).catch((error: unknown) => {
      lastError = error;
      retryAt = now() + RETRY_COOLDOWN_MS;
      throw error;
    }).finally(() => {
      inFlight = undefined;
    });
    inFlight = request;
    return request;
  };

  async function publicFeed(): Promise<PublicFeedSnapshot> {
    const age = snapshot ? now() - loadedAt : Infinity;
    if (snapshot && age < FRESH_MS) return snapshot;
    if (snapshot && age <= MAX_STALE_MS) {
      if (!inFlight && now() >= retryAt) void refresh().catch(() => {});
      return snapshot;
    }
    // Past the stale window, still prefer the last good data over an error page; only a cold start can fail.
    if (snapshot) return (inFlight ?? (now() < retryAt ? Promise.reject(lastError) : refresh())).catch(() => snapshot!);
    if (inFlight) return inFlight;
    if (now() < retryAt) throw lastError ?? new Error("Public feed refresh is cooling down");
    return refresh();
  }
  /** When the data being served was last loaded successfully (ms), or null before the first load. */
  return Object.assign(publicFeed, { loadedAt: () => (snapshot ? loadedAt : null) });
}

function configuredClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Missing public Supabase configuration");
  // This client has no cookie adapter and keeps no auth session. Only public views/tables are queried.
  return createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

async function loadJobs(db: ReturnType<typeof configuredClient>, cutoff: string) {
  const jobs = new Map<string, Candidate>();
  let after: Pick<Candidate, "id" | "first_seen"> | undefined;
  for (;;) {
    let query = db.from("feed_jobs").select(JOB_COLUMNS)
      .gte("last_seen", cutoff).order("first_seen", { ascending: false }).order("id", { ascending: true })
      .limit(PAGE_SIZE);
    if (after) {
      // A job ID can contain PostgREST filter punctuation.
      query = query.or(`first_seen.lt.${after.first_seen},and(first_seen.eq.${after.first_seen},id.gt.${JSON.stringify(after.id)})`);
    }
    const { data, error } = await query;
    if (error) throw new Error(`Could not load public feed jobs: ${error.message}`);
    // A merge between pages can move a previously loaded job to an older first_seen.
    for (const job of data) if (!jobs.has(job.id)) jobs.set(job.id, cleanListing(job));
    if (data.length < PAGE_SIZE) return [...jobs.values()];
    after = data.at(-1);
  }
}

async function loadCompanies(db: ReturnType<typeof configuredClient>) {
  const companies = new Set<string>();
  const companyNames: string[] = [];
  let after: string | undefined;
  for (;;) {
    let query = db.from("default_top_companies").select("name").order("name", { ascending: true }).limit(PAGE_SIZE);
    if (after !== undefined) query = query.gt("name", after);
    const { data, error } = await query;
    if (error) throw new Error(`Could not load default top companies: ${error.message}`);
    for (const { name } of data) {
      const trimmed = name.trim();
      const key = trimmed.toLocaleLowerCase("en-US");
      if (key && !companies.has(key)) {
        companies.add(key);
        companyNames.push(trimmed);
      }
    }
    if (data.length < PAGE_SIZE) return companyNames;
    after = data.at(-1)?.name;
  }
}

async function loadSnapshot(): Promise<PublicFeedSnapshot> {
  const db = configuredClient();
  const cutoff = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
  const [jobs, companies] = await Promise.all([loadJobs(db, cutoff), loadCompanies(db)]);
  prepareFeed(jobs);
  return { jobs, companies };
}

const shared = globalThis as typeof globalThis & { __internshipWatcherPublicFeedCache?: ReturnType<typeof createPublicFeedCache> };
const cachedPublicFeed = shared.__internshipWatcherPublicFeedCache ??= createPublicFeedCache(loadSnapshot);

export function publicFeed(): Promise<PublicFeedSnapshot> {
  return cachedPublicFeed();
}

export const publicFeedLoadedAt = () => cachedPublicFeed.loadedAt();
