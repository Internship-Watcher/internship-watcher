import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import { cacheSlot, PUBLIC_CHECK_MS, readSharedPublic, type SharedRead } from "./shared-public-cache.ts";

export type FeedHead = { version: number; updatedAt: number };
export type PostingHead = { published: number; fullPublished: number; snapshot: number; signals: number };

let publicClient: ReturnType<typeof makePublicClient> | undefined;

function makePublicClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Missing public Supabase configuration");
  return createClient<Database>(url, key, {
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export function publicDataClient() {
  return publicClient ??= makePublicClient();
}

export function validateFeedHead(head: FeedHead) {
  if (!head || !Number.isSafeInteger(head.version) || head.version < 0 ||
      !Number.isSafeInteger(head.updatedAt) || head.updatedAt <= 0) {
    throw new Error("Invalid public feed publication");
  }
  return head;
}

export function feedHeadAt(shared: SharedRead, now: number, load: () => Promise<FeedHead | null>) {
  return shared(`feed-head:${cacheSlot(now, PUBLIC_CHECK_MS)}`, async () => {
    const head = await load();
    return head && validateFeedHead(head);
  });
}

export function postingHeadAt(shared: SharedRead, now: number, load: () => Promise<PostingHead | null>) {
  return shared(`posting-index-head:${cacheSlot(now, PUBLIC_CHECK_MS)}`, async () => {
    const marker = await load();
    if (!marker || ![marker.snapshot, marker.signals, marker.published, marker.fullPublished].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("Invalid posting index generation");
    }
    return marker;
  });
}

export async function loadFeedHead() {
  const { data, error, status } = await publicDataClient().rpc("feed_change_head")
    .abortSignal(AbortSignal.timeout(5000));
  if (status === 404 && (!error?.code || error.code === "PGRST202" || error.code === "42883")) return null;
  if (error) throw new Error(`Could not check public feed version: ${error.message}`);
  if (!data) throw new Error("Missing public feed publication");
  return data as FeedHead;
}

export async function loadPostingHead() {
  const { data, error } = await publicDataClient().rpc("posting_index_head")
    .abortSignal(AbortSignal.timeout(4000));
  if (error) throw new Error(`Posting generation unavailable: ${error.code}`);
  return data as PostingHead | null;
}

type Heads = Promise<readonly [FeedHead | null, PostingHead | null]>;
let recent: { slot: number; heads: Heads } | undefined;

/** The published versions. Every open tab asks, so each server reads them once per slot. */
export async function readPublicationHeads(now: number) {
  if (process.env.POSTING_INDEX_SOURCE !== "supabase") return [null, null] as const;
  const slot = cacheSlot(now, PUBLIC_CHECK_MS);
  if (recent?.slot === slot) return recent.heads;
  const heads: Heads = Promise.all([feedHeadAt(readSharedPublic, now, loadFeedHead), postingHeadAt(readSharedPublic, now, loadPostingHead)]);
  recent = { slot, heads };
  heads.catch(() => { if (recent?.heads === heads) recent = undefined; });
  return heads;
}
