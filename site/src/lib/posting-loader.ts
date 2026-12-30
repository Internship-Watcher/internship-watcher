import { cacheSlot, PUBLIC_CHECK_MS, type SharedRead } from "./shared-public-cache.ts";
import { createSnapshotCache } from "./snapshot-cache.ts";

type PostingSource<T> = {
  shared: SharedRead;
  now?: () => number;
  generation: () => Promise<number | null>;
  read: (generation: number) => Promise<T>;
};

export function createPostingLoader<T>({ shared, now = Date.now, generation, read }: PostingSource<T>) {
  let current: { version: number; value: T } | undefined;
  return createSnapshotCache(async () => {
    const version = await shared(`posting-head:${cacheSlot(now(), PUBLIC_CHECK_MS)}`, async () => {
      const marker = await generation();
      if (marker === null || !Number.isSafeInteger(marker) || marker <= 0) throw new Error("Invalid posting generation");
      return marker;
    });
    if (current?.version === version) return current.value;
    const value = await shared(`posting-payload:${version}`, () => read(version));
    current = { version, value };
    return value;
  }, now);
}
