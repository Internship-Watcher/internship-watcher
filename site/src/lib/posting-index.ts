import { readFile } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import type { ListingSignals } from "./role-highlights";
import type { ScannedSignals } from "./new-postings";
import { createPostingLoader, type PostingHead, type PostingPublication } from "./posting-loader.ts";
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

function configuredClient() {
  return createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

const sharedSnapshot = createPostingLoader({
  shared: readSharedPublic,
  head: async () => {
    const { data, error } = await configuredClient().rpc("posting_index_head")
      .abortSignal(AbortSignal.timeout(4000));
    if (error) throw new Error(`Posting generation unavailable: ${error.code}`);
    return data as PostingHead | null;
  },
  readSnapshot: async (generation): Promise<Snapshot> => {
    // Constrain the payload to the checked generation, including during a concurrent publication.
    const { data, error } = await configuredClient().from("posting_snapshot").select("payload")
      .eq("id", true).eq("generated_ms", generation).abortSignal(AbortSignal.timeout(4000)).single();
    const snapshot = data?.payload as Snapshot | undefined;
    if (error || !snapshot?.posting?.jobs || Array.isArray(snapshot.posting.jobs) ||
        typeof snapshot.posting.jobs !== "object" || !snapshot.simplify || !snapshot.vanshb03) {
      throw new Error(`Posting refresh unavailable: ${error?.code ?? "invalid payload"}`);
    }
    return snapshot;
  },
  readSignals: async (revision): Promise<ScannedSignals[]> => {
    const { data, error } = await configuredClient().rpc("read_posting_signals", { revision })
      .abortSignal(AbortSignal.timeout(4000));
    if (error || !Array.isArray(data)) throw new Error(`Posting signals unavailable: ${error?.code ?? "revision changed"}`);
    return data as ScannedSignals[];
  },
});

export async function readFeedIndex(now: number) {
  if (process.env.POSTING_INDEX_SOURCE === "supabase") {
    const loaded = await sharedSnapshot();
    return feedIndex(loaded?.snapshot ?? null, now, loaded?.signals, loaded?.publication);
  }
  const [posting, simplify, vanshb03] = await Promise.all([
    localFile(".posting-index.json"), localFile(".simplify-status.json"), localFile(".vanshb03-status.json"),
  ]);
  return feedIndex({ posting, simplify, vanshb03 }, now);
}
