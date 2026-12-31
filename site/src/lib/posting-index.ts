import { readFile } from "node:fs/promises";
import { loadPostingHead, publicDataClient } from "./publication-heads.ts";
import type { ListingSignals } from "./role-highlights";
import type { ScannedSignals } from "./new-postings";
import { createPostingLoader, type PostingPublication } from "./posting-loader.ts";
import { readSharedPublic } from "./shared-public-cache.ts";

type PostingIndex = { updated: number; started?: number; checked: number; total: number; jobs: Record<string, ListingSignals> };
type Status = { updated: number; closed: string[]; offers: string[] };
export type Snapshot = { posting: PostingIndex | null; simplify: Status | null; vanshb03: Status | null };
export const SNAPSHOT_TTL = 48 * 3600_000;

function fresh<T extends { updated: number }>(value: T | null | undefined, now: number) {
  return value && Number.isFinite(value.updated) && value.updated <= now && now - value.updated < SNAPSHOT_TTL ? value : null;
}

export function status(data: Status | null | undefined, source: string, now: number) {
  const valid = (ids: unknown) => Array.isArray(ids) && ids.every(id => typeof id === "string" && id.startsWith(source + ":"));
  return data && valid(data.closed) && valid(data.offers) ? fresh(data, now) : null;
}

export function feedIndex(snapshot: Snapshot | null, now: number, signals: ScannedSignals[] = [],
  publication?: PostingPublication) {
  const simplify = status(snapshot?.simplify, "simplify", now);
  const vansh = status(snapshot?.vanshb03, "vanshb03", now);
  const closed = [...(simplify?.closed ?? []), ...(vansh?.closed ?? [])];
  // Status rows carry no observation time of their own, so each takes its snapshot's.
  const closedAt = Object.fromEntries([simplify, vansh].flatMap(source => source?.closed.map(id => [id, source.updated]) ?? []));
  const observed = closed.length ? { closedAt } : {};
  const full = fresh(snapshot?.posting, now);
  const posting = full?.checked && full.jobs && typeof full.jobs === "object" && !Array.isArray(full.jobs) ? full : null;
  // Keep full-scan coverage separate from new observations. A board missed by
  // the full scan can keep its earlier incremental evidence until it expires.
  const jobs = { ...posting?.jobs };
  let updated = posting?.updated ?? 0;
  for (const row of signals) {
    if (!fresh({ updated: row.scanned_ms }, now)) continue;
    if (Object.hasOwn(jobs, row.job_id) && row.scanned_ms < (posting?.started ?? posting?.updated ?? 0)) continue;
    jobs[row.job_id] = row.signals;
    updated = Math.max(updated, row.scanned_ms);
  }
  if (!updated) return { index: null, closed, ...observed };
  for (const id of [...(simplify?.offers ?? []), ...(vansh?.offers ?? [])]) {
    if (!jobs[id]?.sponsorship) jobs[id] = { ...jobs[id], sponsorship: "welcome", viaFeed: true };
  }
  // Kept aside in case the pipeline has seen a closed job since (see reopenSeen).
  const hidden: PostingIndex["jobs"] = {};
  for (const id of closed) {
    if (jobs[id]) hidden[id] = jobs[id];
    delete jobs[id];
  }
  if (publication && publication.published <= now) updated = Math.max(updated, publication.published);
  const fullUpdated = posting ? Math.max(posting.updated,
    publication && publication.fullPublished <= now ? publication.fullPublished : 0) : null;
  return { index: { updated, fullUpdated,
    checked: posting?.checked ?? 0, total: posting?.total ?? 0, jobs, hidden }, closed, ...observed };
}

async function localFile(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Posting file unavailable", path);
    return null;
  }
}

const sharedSnapshot = createPostingLoader({
  shared: readSharedPublic,
  head: loadPostingHead,
  readSnapshot: async (generation): Promise<Snapshot> => {
    // Constrain the payload to the checked generation, including during a concurrent publication.
    const { data, error } = await publicDataClient().from("posting_snapshot").select("payload")
      .eq("id", true).eq("generated_ms", generation).abortSignal(AbortSignal.timeout(4000)).single();
    const snapshot = data?.payload as Snapshot | undefined;
    if (error || !snapshot?.posting?.jobs || Array.isArray(snapshot.posting.jobs) ||
        typeof snapshot.posting.jobs !== "object" || !snapshot.simplify || !snapshot.vanshb03) {
      throw new Error(`Posting refresh unavailable: ${error?.code ?? "invalid payload"}`);
    }
    return snapshot;
  },
  readSignals: async (revision): Promise<ScannedSignals[]> => {
    const { data, error } = await publicDataClient().rpc("read_posting_signals", { revision })
      .abortSignal(AbortSignal.timeout(4000));
    if (error || !Array.isArray(data)) throw new Error(`Posting signals unavailable: ${error?.code ?? "revision changed"}`);
    return data as ScannedSignals[];
  },
});

type LoadedPosting = NonNullable<Awaited<ReturnType<typeof sharedSnapshot>>>;
let preparedIndex: {
  loaded: LoadedPosting; at: number; until: number; result: ReturnType<typeof feedIndex>;
} | undefined;

/** Reuse the merge until a publication changes or time affects any source's validity. */
function preparedFeedIndex(loaded: LoadedPosting, now: number) {
  if (preparedIndex?.loaded === loaded && now >= preparedIndex.at && now < preparedIndex.until) return preparedIndex;
  const { snapshot, signals, publication } = loaded;
  const dates = [snapshot?.posting?.updated, snapshot?.simplify?.updated, snapshot?.vanshb03?.updated,
    ...signals.map(row => row.scanned_ms)];
  let until = Infinity;
  for (const time of dates) {
    if (time === undefined || !Number.isFinite(time)) continue;
    const boundary = time > now ? time : time + SNAPSHOT_TTL;
    if (boundary > now) until = Math.min(until, boundary);
  }
  for (const time of [publication.published, publication.fullPublished]) if (time > now) until = Math.min(until, time);
  const result = feedIndex(snapshot, now, signals, publication);
  return preparedIndex = { loaded, at: now, until, result };
}

export async function readFeedIndex(now: number, minimum?: { snapshot: number; signals: number }) {
  if (process.env.POSTING_INDEX_SOURCE === "supabase") {
    const loaded = await sharedSnapshot(minimum && (last =>
      last.generation.snapshot < minimum.snapshot || last.generation.signals < minimum.signals));
    if (!loaded) return { index: null, closed: [], generation: null, generationUntil: null };
    const { result, until } = preparedFeedIndex(loaded, now);
    return { ...result, generation: loaded.generation, generationUntil: Number.isFinite(until) ? until : null };
  }
  const [posting, simplify, vanshb03] = await Promise.all([
    localFile(".posting-index.json"), localFile(".simplify-status.json"), localFile(".vanshb03-status.json"),
  ]);
  return { ...feedIndex({ posting, simplify, vanshb03 }, now), generation: null, generationUntil: null };
}
