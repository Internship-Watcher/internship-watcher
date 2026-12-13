import { feedIndex, type Snapshot, status } from "./posting-index.ts";

// Unlike the live feed (which can degrade gracefully), deployment requires all three sources.
export function verifySnapshot(row: { generated_ms: number; payload: unknown } | null, now: number) {
  const snapshot = row?.payload as Snapshot | undefined;
  const posting = snapshot?.posting;
  if (!row || !posting || posting.updated !== row.generated_ms || !feedIndex(snapshot, now).index ||
    !Number.isSafeInteger(posting.checked) || !Number.isSafeInteger(posting.total) ||
    posting.checked <= 0 || posting.checked > posting.total) {
    throw new Error("Missing, expired or invalid board snapshot");
  }
  for (const source of ["simplify", "vanshb03"] as const) {
    if (!status(snapshot[source], source, now)) throw new Error(`Missing, expired or invalid ${source} status`);
  }
  return { checked: posting.checked, total: posting.total, generated: new Date(row.generated_ms).toISOString() };
}
