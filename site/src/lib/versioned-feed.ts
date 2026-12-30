import { cleanListing } from "./listing-text.ts";
import type { Candidate } from "./recommendation-types.ts";
import { cacheSlot, PUBLIC_CHECK_MS, type SharedRead } from "./shared-public-cache.ts";

export type PublicFeedSnapshot = { jobs: Candidate[]; companies: string[]; updatedAt?: number };
type Head = { version: number; updatedAt: number };
export type FeedUpdate = Head & { jobs: Candidate[]; removed: string[]; companies?: string[]; reset?: boolean };
type FeedState = PublicFeedSnapshot & Head;
type FeedSource = {
  now?: () => number;
  shared: SharedRead;
  head: () => Promise<Head | null>;
  read: (since: number | null) => Promise<FeedUpdate>;
  fallback: () => Promise<PublicFeedSnapshot>;
};

const CHECKPOINT_MS = 24 * 60 * 60_000;
const LEGACY_MS = 60 * 60_000;

export function validateFeedHead(head: Head) {
  if (!head || !Number.isSafeInteger(head.version) || head.version < 0 ||
      !Number.isSafeInteger(head.updatedAt) || head.updatedAt <= 0) {
    throw new Error("Invalid public feed publication");
  }
  return head;
}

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
  const jobs = new Map(base?.jobs.map(job => [job.id, job]));
  for (const id of update.removed) jobs.delete(id);
  for (const job of update.jobs) jobs.set(job.id, cleanListing(job));
  if (!jobs.size) throw new Error("Empty public feed update");
  return {
    version: update.version, updatedAt: update.updatedAt,
    companies: update.companies ? normalizeFeedCompanies(update.companies) : base!.companies,
    jobs: [...jobs.values()].sort((a, b) => Date.parse(b.first_seen) - Date.parse(a.first_seen) ||
      (a.first_seen < b.first_seen ? 1 : a.first_seen > b.first_seen ? -1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

export function createFeedLoader({ now = Date.now, shared, head, read, fallback }: FeedSource) {
  let current: FeedState | undefined;
  let legacy: PublicFeedSnapshot | undefined;
  let legacySlot: number | undefined;

  const full = (key: string) => shared(key, async () => checked(await read(null), null));

  return async (): Promise<PublicFeedSnapshot> => {
    const at = now();
    const day = cacheSlot(at, CHECKPOINT_MS);
    const checkpoint = () => full(`feed-checkpoint:${day}`).then(value => merge(value));
    let tip: Head | null;
    try {
      tip = await shared(`feed-head:${cacheSlot(at, PUBLIC_CHECK_MS)}`, async () => {
        const value = await head();
        return value && validateFeedHead(value);
      });
    } catch (error) {
      if (current || legacy) throw error;
      // Just after midnight UTC, only yesterday's checkpoint may be cached.
      return checkpoint().catch(() => full(`feed-checkpoint:${day - 1}`).then(value => merge(value)))
        .catch(() => { throw error; });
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
