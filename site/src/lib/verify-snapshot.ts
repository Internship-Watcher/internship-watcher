import { SNAPSHOT_TTL, feedIndex, type Snapshot, status } from "./posting-index.ts";

// Unlike the live feed (which can degrade gracefully), deployment requires all three sources.
export function verifySnapshot(row: { generated_ms: number; payload: unknown } | null, now: number) {
  const snapshot = row?.payload as Snapshot | undefined;
  const posting = snapshot?.posting;
  if (!row || !posting || posting.updated !== row.generated_ms || !feedIndex(snapshot, now).index ||
    !Number.isSafeInteger(posting.checked) || !Number.isSafeInteger(posting.total) ||
    posting.checked <= 0 || posting.checked > posting.total) {
    throw new Error("Missing, expired or invalid board snapshot");
  }
  let oldest = row.generated_ms;
  for (const source of ["simplify", "vanshb03"] as const) {
    const aggregate = status(snapshot[source], source, now);
    if (!aggregate) throw new Error(`Missing, expired or invalid ${source} status`);
    oldest = Math.min(oldest, aggregate.updated);
  }
  const expires = oldest + SNAPSHOT_TTL;
  return { firstExpiry: new Date(expires).toISOString(), refreshDue: expires - now <= 12 * 3600_000,
    checked: posting.checked, total: posting.total, generated: new Date(row.generated_ms).toISOString() };
}
