import { type SharedRead } from "./shared-public-cache.ts";
import { postingHeadAt, type PostingHead } from "./publication-heads.ts";
import { createSnapshotCache } from "./snapshot-cache.ts";

export type { PostingHead } from "./publication-heads.ts";

export type PostingPublication = { published: number; fullPublished: number };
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
    const version = await postingHeadAt(shared, now(), head);
    const [full, incremental] = await Promise.all([
      version.snapshot ? snapshot(version.snapshot) : null,
      version.signals ? signals(version.signals) : [],
    ]);
    return { snapshot: full, signals: incremental,
      publication: { published: version.published, fullPublished: version.fullPublished }, generation: version };
  }, now);
}
