// Cache public data only. The reader still checks its publication age on every use.
export function createSnapshotCache<T>(load: () => Promise<T>, now = Date.now) {
  let last: T | null = null;
  let retryAt = 0;
  let pending: Promise<T | null> | undefined;
  return () => {
    if (now() < retryAt) return Promise.resolve(last);
    return pending ??= load().then(value => {
      retryAt = now() + 300_000;
      return last = value;
    }).catch(() => {
      retryAt = now() + 30_000;
      return last;
    }).finally(() => { pending = undefined; });
  };
}
