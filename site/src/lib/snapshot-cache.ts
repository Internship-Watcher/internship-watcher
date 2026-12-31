// Cache public data only. The reader still checks its publication age on every use.
export function createSnapshotCache<T>(load: () => Promise<T>, now = Date.now) {
  let last: T | null = null;
  let retryAt = 0;
  let failed = false;
  let pending: Promise<T | null> | undefined;
  return (needsNewer?: (last: T) => boolean) => {
    if (now() < retryAt && (failed || !last || !needsNewer?.(last))) return Promise.resolve(last);
    return pending ??= load().then(value => {
      retryAt = now() + 300_000;
      failed = false;
      return last = value;
    }).catch(() => {
      retryAt = now() + 30_000;
      failed = true;
      return last;
    }).finally(() => { pending = undefined; });
  };
}
