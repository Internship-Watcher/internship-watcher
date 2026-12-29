import { readFile } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import type { ListingSignals } from "./role-highlights";
import { createSnapshotCache } from "./snapshot-cache.ts";

type PostingIndex = { updated: number; checked: number; total: number; jobs: Record<string, ListingSignals> };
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

export function feedIndex(snapshot: Snapshot | null, now: number) {
  const simplify = status(snapshot?.simplify, "simplify", now);
  const vansh = status(snapshot?.vanshb03, "vanshb03", now);
  const closed = [...(simplify?.closed ?? []), ...(vansh?.closed ?? [])];
  // Status rows carry no observation time of their own, so each takes its snapshot's.
  const closedAt = Object.fromEntries([simplify, vansh].flatMap(source => source?.closed.map(id => [id, source.updated]) ?? []));
  const observed = closed.length ? { closedAt } : {};
  const posting = fresh(snapshot?.posting, now);
  if (!posting?.checked || !posting.jobs || typeof posting.jobs !== "object" || Array.isArray(posting.jobs)) {
    return { index: null, closed, ...observed };
  }
  // Do not mutate the cached index: aggregate evidence can expire before the board scan.
  const jobs = { ...posting.jobs };
  for (const id of [...(simplify?.offers ?? []), ...(vansh?.offers ?? [])]) {
    if (!jobs[id]?.sponsorship) jobs[id] = { ...jobs[id], sponsorship: "welcome", viaFeed: true };
  }
  // Kept aside in case the pipeline has seen a closed job since (see reopenSeen).
  const hidden: PostingIndex["jobs"] = {};
  for (const id of closed) {
    if (jobs[id]) hidden[id] = jobs[id];
    delete jobs[id];
  }
  return { index: { ...posting, jobs, hidden }, closed, ...observed };
}

async function localFile(path: string) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Posting file unavailable", path);
    return null;
  }
}

const sharedSnapshot = createSnapshotCache(async (): Promise<Snapshot> => {
  const db = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await db.from("posting_snapshot").select("payload").eq("id", true)
    .abortSignal(AbortSignal.timeout(4000)).single();
  const snapshot = data?.payload as Snapshot | undefined;
  if (error || !snapshot?.posting?.jobs || !snapshot.simplify || !snapshot.vanshb03) {
    console.warn("Shared posting snapshot unavailable", error?.code ?? "invalid payload");
    throw new Error("Posting refresh unavailable");
  }
  return snapshot;
});

export async function readFeedIndex(now: number) {
  if (process.env.POSTING_INDEX_SOURCE === "supabase") return feedIndex(await sharedSnapshot(), now);
  const [posting, simplify, vanshb03] = await Promise.all([
    localFile(".posting-index.json"), localFile(".simplify-status.json"), localFile(".vanshb03-status.json"),
  ]);
  return feedIndex({ posting, simplify, vanshb03 }, now);
}
