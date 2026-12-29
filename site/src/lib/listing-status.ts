import type { ListingSignals } from "./role-highlights";

type Source = "simplify" | "vanshb03";
type Index = { jobs: Record<string, ListingSignals>; hidden?: Record<string, ListingSignals> };

/** Drops "closed" statuses that are older than the pipeline's latest sighting of the same job. */
export function reopenSeen<I extends Index>(
  result: { index: I | null; closed: string[]; closedAt?: Record<string, number> },
  jobs: { id: string; last_seen: string }[],
): { index: I | null; closed: string[] } {
  const { index, closed, closedAt } = result;
  if (!closedAt) return { index, closed };
  const reopened = new Set<string>();
  for (const job of jobs) {
    if (Object.hasOwn(closedAt, job.id) && Date.parse(job.last_seen) > closedAt[job.id]) reopened.add(job.id);
  }
  if (!reopened.size) return { index, closed };
  const restored = [...reopened].flatMap(id => index?.hidden?.[id] ? [[id, index.hidden[id]] as const] : []);
  return {
    index: index && { ...index, jobs: { ...index.jobs, ...Object.fromEntries(restored) } },
    closed: closed.filter(id => !reopened.has(id)),
  };
}

export function aggregateStatus(source: Source, rows: unknown[], feedIds: Set<string>) {
  const active = new Set<string>();
  const closed = new Set<string>();
  const offers = new Set<string>();
  let valid = false;
  for (const row of rows) {
    if (!row || typeof row !== "object" || !("id" in row) || !("active" in row)) continue;
    if (typeof row.id !== "string" || !row.id.trim()) continue;
    if (typeof row.active !== "boolean") continue;
    valid = true;
    const id = source + ":" + row.id;
    if (!feedIds.has(id)) continue;
    if (row.active === false) closed.add(id);
    if (row.active === true) {
      active.add(id);
      if ("sponsorship" in row && row.sponsorship === "Offers Sponsorship") offers.add(id);
    }
  }
  if (!valid) throw new Error(`No valid ${source} listing statuses`);
  return { closed: [...closed].filter(id => !active.has(id)), offers: [...offers] };
}
