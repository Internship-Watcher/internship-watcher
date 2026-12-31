import { cacheSlot, PUBLIC_CHECK_MS, type SharedRead } from "./shared-public-cache.ts";
import { createSnapshotCache } from "./snapshot-cache.ts";

export type PostingPublication = { published: number; fullPublished: number };
export type PostingHead = PostingPublication & { snapshot: number; signals: number };
type PostingSource<T, S> = {
  shared: SharedRead;
  now?: () => number;
  head: () => Promise<PostingHead | null>;
  readSnapshot: (generation: number) => Promise<T>;
  readSignals: (revision: number) => Promise<S[]>;
};

function versionedPayload<T>(shared: SharedRead, key: string, read: (version: number) => Promise<T>) {
  let current: { version: number; value: T } | undefined;
  return async (version: number) => {
    if (current?.version === version) return current.value;
    const value = await shared(`${key}:${version}`, () => read(version));
    current = { version, value };
    return value;
  };
}

export function createPostingLoader<T, S>({ shared, now = Date.now, head, readSnapshot, readSignals }: PostingSource<T, S>) {
  const snapshot = versionedPayload(shared, "posting-payload", readSnapshot);
  const signals = versionedPayload(shared, "posting-signals", readSignals);
  return createSnapshotCache(async () => {
    const version = await shared(`posting-index-head:${cacheSlot(now(), PUBLIC_CHECK_MS)}`, async () => {
      const marker = await head();
      if (!marker || ![marker.snapshot, marker.signals, marker.published, marker.fullPublished].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("Invalid posting index generation");
      }
      return marker;
    });
    const [full, incremental] = await Promise.all([
      version.snapshot ? snapshot(version.snapshot) : null,
      version.signals ? signals(version.signals) : [],
    ]);
    return { snapshot: full, signals: incremental,
      publication: { published: version.published, fullPublished: version.fullPublished } };
  }, now);
}
