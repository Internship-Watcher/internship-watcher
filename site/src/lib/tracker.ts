import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApplicationStatus, Database } from "./database.types";
import { identityFilters } from "./feed-tracking.ts";

type DB = SupabaseClient<Database>;
const columns = {
  company: "jobs(company)", title: "jobs(title)", status: "status",
  appliedAt: "applied_at", followUpOn: "follow_up_on", notes: "notes",
};
export type SortKey = keyof typeof columns;
export type PostingFilter = "all" | "open" | "closed";
export type TrackerQuery = { filter: ApplicationStatus | "all"; posting?: PostingFilter; sort: SortKey; ascending: boolean };
export const defaultQuery: TrackerQuery = { filter: "all", sort: "appliedAt", ascending: false };
export const pageSize = 100;

export async function trackerPage(db: DB, userId: string, query: TrackerQuery, offset: number, limit: number) {
  // Posting filters need the identity-wide state before pagination and counting.
  const filtered = query.posting === "open" || query.posting === "closed";
  const batchSize = 100;
  const rows: { company: string; title: string; url: string; postingClosed: boolean; jobId: string;
    status: ApplicationStatus; updatedAt: string; appliedAt: string | null; followUpOn: string | null; notes: string | null }[] = [];
  let total = 0;
  let cursor = filtered ? 0 : offset;
  for (;;) {
    let request = db.from("user_jobs")
      .select("job_id,status,applied_at,follow_up_on,notes,updated_at,jobs!inner(company,title,url,identity,closed_at)", { count: "exact" })
      .eq("user_id", userId);
    if (query.filter !== "all") request = request.eq("status", query.filter);
    const size = filtered ? batchSize : limit;
    const { data, count, error } = await request
      .order(columns[query.sort], { ascending: query.ascending, nullsFirst: false })
      .order("job_id").range(cursor, cursor + size - 1);
    if (error) throw error;
    if (count === null) throw new Error("Missing tracker count");

    const open = new Set<string>();
    const identities = data.filter(row => row.jobs.closed_at !== null).map(row => row.jobs.identity);
    for (const filter of identityFilters(identities)) {
      let start = 0;
      for (;;) {
        const { data: copies, error: copiesError } = await db.from("jobs").select("identity")
          .filter("identity", "in", `(${filter})`).is("closed_at", null)
          .order("id").range(start, start + batchSize - 1);
        if (copiesError) throw copiesError;
        for (const copy of copies) open.add(copy.identity);
        if (copies.length < batchSize) break;
        start += copies.length;
      }
    }
    for (const row of data) {
      const postingClosed = row.jobs.closed_at !== null && !open.has(row.jobs.identity);
      if (filtered && postingClosed !== (query.posting === "closed")) continue;
      if (!filtered || (total >= offset && total < offset + limit)) {
        rows.push({ company: row.jobs.company, title: row.jobs.title, url: row.jobs.url,
          postingClosed, jobId: row.job_id, status: row.status, updatedAt: row.updated_at,
          appliedAt: row.applied_at, followUpOn: row.follow_up_on, notes: row.notes });
      }
      total++;
    }
    if (!filtered) return { rows, total: count };
    cursor += data.length;
    if (!data.length || cursor >= count) return { rows, total };
  }
}

type Event = { status: ApplicationStatus; at: string };
export async function trackerWithHistory(db: DB, userId: string, query: TrackerQuery, offset = 0) {
  const { rows, total } = await trackerPage(db, userId, query, offset, pageSize);
  const events = new Map<string, Event[]>();
  if (rows.length) {
    // A page can hold far more than one request returns (six events per role is normal), so read
    // every event. Ties on `at` are broken by id so pages never skip or repeat a row.
    const eventPage = 500;
    for (let start = 0; ; start += eventPage) {
      const { data, error } = await db.from("user_job_events").select("job_id,status,at")
        .eq("user_id", userId).in("job_id", rows.map(row => row.jobId))
        .order("at", { ascending: false }).order("id", { ascending: false }).range(start, start + eventPage - 1);
      if (error) throw error;
      for (const { job_id, ...event } of data) {
        const history = events.get(job_id) ?? [];
        history.push(event);
        events.set(job_id, history);
      }
      if (data.length < eventPage) break;
    }
  }
  return { rows: rows.map(row => ({ ...row, events: events.get(row.jobId) ?? [] })), total };
}
export type TrackerPage = Awaited<ReturnType<typeof trackerWithHistory>>;

export async function saveTrackerEdit(db: DB, userId: string, row: { jobId: string; updatedAt: string },
  values: { status: ApplicationStatus } | { notes: string }) {
  // The database trigger advances updated_at on every write. Keep its full precision.
  // A cleared note is stored as null, so an empty note never blocks unsaving the job.
  const write = "notes" in values && !values.notes.trim() ? { notes: null } : values;
  const { data, error } = await db.from("user_jobs").update(write).eq("user_id", userId)
    .eq("job_id", row.jobId).eq("updated_at", row.updatedAt)
    .select("status,applied_at,follow_up_on,notes,updated_at").maybeSingle();
  if (error) throw error;
  return data;
}
