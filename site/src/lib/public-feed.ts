import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import type { Candidate } from "./recommendation-types";

export type PublicFeedSnapshot = { jobs: Candidate[]; companies: string[] };

const FRESH_MS = 60_000;
const MAX_STALE_MS = 5 * 60_000;
const RETRY_COOLDOWN_MS = 10_000;
const PAGE_SIZE = 1000;
const PAGE_BATCH_SIZE = 4;
const JOB_COLUMNS = "id,identity,company,title,location,url,source,terms,category,first_seen,last_seen,member_identities";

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

async function loadSnapshot(): Promise<PublicFeedSnapshot> {
  const db = configuredClient();
  const cutoff = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
  const [firstPage, firstCompanies] = await Promise.all([
    db.from("feed_jobs").select(JOB_COLUMNS, { count: "exact" })
      .gte("last_seen", cutoff).order("last_seen", { ascending: false }).order("id", { ascending: true })
      .range(0, PAGE_SIZE - 1),
    db.from("default_top_companies").select("name", { count: "exact" }).order("name", { ascending: true })
      .range(0, PAGE_SIZE - 1),
  ]);
  if (firstPage.error) throw new Error(`Could not load public feed jobs: ${firstPage.error.message}`);
  if (firstPage.count === null) throw new Error("Public feed job count was unavailable");
  if (firstCompanies.error) throw new Error(`Could not load default top companies: ${firstCompanies.error.message}`);
  if (firstCompanies.count === null) throw new Error("Default top company count was unavailable");

  const jobPageData: Candidate[][] = [[...firstPage.data]];
  const companyPageData: { name: string }[][] = [[...firstCompanies.data]];
  const jobPages = Math.ceil(firstPage.count / PAGE_SIZE);
  const companyPages = Math.ceil(firstCompanies.count / PAGE_SIZE);
  const pageTasks: (() => Promise<void>)[] = [];

  for (let pageNumber = 1; pageNumber < jobPages; pageNumber++) {
    const page = pageNumber;
    pageTasks.push(async () => {
      const result = await db.from("feed_jobs").select(JOB_COLUMNS)
        .gte("last_seen", cutoff).order("last_seen", { ascending: false }).order("id", { ascending: true })
        .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
      if (result.error) throw new Error(`Could not load public feed jobs: ${result.error.message}`);
      jobPageData[page] = result.data;
    });
  }
  for (let pageNumber = 1; pageNumber < companyPages; pageNumber++) {
    const page = pageNumber;
    pageTasks.push(async () => {
      const result = await db.from("default_top_companies").select("name")
        .order("name", { ascending: true }).range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
      if (result.error) throw new Error(`Could not load default top companies: ${result.error.message}`);
      companyPageData[page] = result.data;
    });
  }
  for (let start = 0; start < pageTasks.length; start += PAGE_BATCH_SIZE) {
    await Promise.all(pageTasks.slice(start, start + PAGE_BATCH_SIZE).map(task => task()));
  }
  const companies = new Set<string>();
  const companyNames: string[] = [];
  for (const { name } of companyPageData.flat()) {
    const key = name.trim().toLocaleLowerCase("en-US");
    if (key && !companies.has(key)) {
      companies.add(key);
      companyNames.push(name.trim());
    }
  }
  // An insertion during a multi-page refresh can shift a boundary by one.
  // Keep the first occurrence in the original server order.
  const seen = new Set<string>();
  const jobs = jobPageData.flat().filter(job => {
    if (seen.has(job.id)) return false;
    seen.add(job.id);
    return true;
  });
  return { jobs, companies: companyNames };
}

const shared = globalThis as typeof globalThis & { __internshipWatcherPublicFeedCache?: ReturnType<typeof createPublicFeedCache> };
const cachedPublicFeed = shared.__internshipWatcherPublicFeedCache ??= createPublicFeedCache(loadSnapshot);

export function publicFeed(): Promise<PublicFeedSnapshot> {
  return cachedPublicFeed();
}

export const publicFeedLoadedAt = () => cachedPublicFeed.loadedAt();
