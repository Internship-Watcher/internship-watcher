import { cleanListing } from "./listing-text.ts";
import type { Candidate } from "./recommendation-types.ts";
import { cacheSlot, type SharedRead } from "./shared-public-cache.ts";

import { feedHeadAt, validateFeedHead, type FeedHead as Head } from "./publication-heads.ts";

export type PublicFeedSnapshot = { jobs: Candidate[]; companies: string[]; updatedAt?: number; version?: number };
export type FeedUpdate = Head & { jobs: Candidate[]; removed: string[]; companies?: string[]; reset?: boolean };
type FeedState = PublicFeedSnapshot & Head;
type FeedSource = {
  now?: () => number;
  shared: SharedRead;
  /** The CDN's copy of a day's checkpoint, or null. Tried before the shared one. */
  published?: (day: number) => Promise<unknown>;
  head: () => Promise<Head | null>;
  read: (since: number | null) => Promise<FeedUpdate>;
  fallback: () => Promise<PublicFeedSnapshot>;
};

export const CHECKPOINT_MS = 24 * 60 * 60_000;
const LEGACY_MS = 60 * 60_000;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === "string");

function validJob(job: Candidate) {
  return job && typeof job.id === "string" && job.id.length > 0 &&
    [job.identity, job.title, job.company, job.source, job.location, job.url].every(value => typeof value === "string") &&
    (job.category === null || typeof job.category === "string") &&
    strings(job.terms) && strings(job.member_identities) &&
    (job.member_role_labels == null || (Array.isArray(job.member_role_labels) &&
      job.member_role_labels.every(label => typeof label?.company === "string" && typeof label.title === "string"))) &&
    Number.isFinite(Date.parse(job.first_seen)) && Number.isFinite(Date.parse(job.last_seen));
}

/** One full copy a day, shared by every server. */
export const readCheckpoint = (shared: SharedRead, day: number, read: FeedSource["read"]) =>
  shared(`feed-checkpoint:${day}`, async () => checked(await read(null), null));

function checked(update: FeedUpdate, since: number | null) {
  validateFeedHead(update);
  if (!Array.isArray(update.jobs) || !update.jobs.every(validJob) || !strings(update.removed) ||
      (update.companies !== undefined && !strings(update.companies)) ||
      (update.reset !== undefined && typeof update.reset !== "boolean") ||
      (since === null && (update.reset || update.removed.length || !update.companies))) {
    throw new Error("Invalid public feed update");
  }
  if (since === null && !update.jobs.length) throw new Error("Empty public feed checkpoint");
  if (since !== null && update.version > since && !update.reset &&
      !update.jobs.length && !update.removed.length && update.companies === undefined) {
    throw new Error("Invalid empty public feed delta");
  }
  return update;
}

export function normalizeFeedCompanies(names: string[]) {
  const companies = new Map<string, string>();
  for (const raw of names) {
    const name = raw.trim();
    const key = name.toLocaleLowerCase("en-US");
    if (key && !companies.has(key)) companies.set(key, name);
  }
  return [...companies.values()];
}

function merge(update: FeedUpdate, base?: FeedState): FeedState {
  const changed = new Map(update.jobs.map(job => [job.id, cleanListing(job)]));
  const removed = new Set(update.removed);
  const unchanged = base?.jobs.filter(job => !changed.has(job.id) && !removed.has(job.id)) ?? [];
  const jobs = [...unchanged, ...changed.values()];
  if (!jobs.length) throw new Error("Empty public feed update");
  return {
    version: update.version, updatedAt: update.updatedAt,
    companies: update.companies ? normalizeFeedCompanies(update.companies) : base!.companies,
    jobs: jobs.map(job => ({ job, time: Date.parse(job.first_seen) }))
      .sort((a, b) => b.time - a.time ||
        (a.job.first_seen < b.job.first_seen ? 1 : a.job.first_seen > b.job.first_seen ? -1 : 0) ||
        (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0))
      .map(({ job }) => job),
  };
}

export function createFeedLoader({ now = Date.now, shared, published, head, read, fallback }: FeedSource) {
  let current: FeedState | undefined;
  let legacy: PublicFeedSnapshot | undefined;
  let legacySlot: number | undefined;

  const full = (key: string) => shared(key, async () => checked(await read(null), null));

  const daily = async (day: number) => {
    try {
      const update = await published?.(day);
      if (update) return merge(checked(update as FeedUpdate, null));
    } catch (error) {
      console.error("CDN feed checkpoint unavailable, using the shared copy", error);
    }
    return merge(await readCheckpoint(shared, day, read));
  };

  return async (): Promise<PublicFeedSnapshot> => {
    const at = now();
    const day = cacheSlot(at, CHECKPOINT_MS);
    // Just after midnight UTC, only yesterday's checkpoint may be cached.
    const checkpoint = () => daily(day).catch(() => daily(day - 1));
    let tip: Head | null;
    try {
      tip = await feedHeadAt(shared, at, head);
    } catch (error) {
      if (current || legacy) throw error;
      return checkpoint().catch(() => { throw error; });
    }
    if (!tip) {
      const slot = cacheSlot(at, LEGACY_MS);
      if (legacy && legacySlot === slot) return legacy;
      legacy = await shared(`feed-legacy:${slot}`, async () => {
        const snapshot = await fallback();
        if (!snapshot.jobs.length) throw new Error("Empty legacy public feed");
        return { ...snapshot, updatedAt: now() };
      });
      legacySlot = slot;
      return legacy;
    }

    let base = current;
    if (!base) base = await checkpoint();
    if (base.version > tip.version && base.updatedAt <= tip.updatedAt) {
      // The database was restored behind the cached cursor.
      base = merge(await full(`feed-recovery:${tip.updatedAt}:${tip.version}`));
    } else if (base.version < tip.version) {
      const since = base.version;
      const target = tip.version;
      try {
        const update = await shared(`feed-delta:${since}:${target}`, async () => {
          const result = checked(await read(since), since);
          if (!result.reset && result.version < target) throw new Error("Invalid public feed delta version");
          return result;
        });
        base = update.reset
          ? merge(await full(`feed-recovery:${tip.updatedAt}:${target}`))
          : merge(update, base);
      } catch (error) {
        if (current || legacy) throw error;
        return base;
      }
    }
    if (base.version === tip.version && base.updatedAt < tip.updatedAt) base = { ...base, updatedAt: tip.updatedAt };
    current = base;
    return base;
  };
}
