import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApplicationStatus, Database } from "./database.types";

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
  let request = db.from("user_jobs")
    .select("job_id,status,applied_at,follow_up_on,notes,updated_at,jobs!inner(company,title,url,closed_at)", { count: "exact" })
    .eq("user_id", userId);
  if (query.filter !== "all") request = request.eq("status", query.filter);
  if (query.posting === "open") request = request.is("jobs.closed_at", null);
  if (query.posting === "closed") request = request.not("jobs.closed_at", "is", null);
  const { data, count, error } = await request
    .order(columns[query.sort], { ascending: query.ascending, nullsFirst: false })
    .order("job_id").range(offset, offset + limit - 1);
  if (error) throw error;
  if (count === null) throw new Error("Missing tracker count");
  const rows = data.map(row => ({
    company: row.jobs.company, title: row.jobs.title, url: row.jobs.url,
    postingClosed: row.jobs.closed_at !== null, jobId: row.job_id, status: row.status, updatedAt: row.updated_at,
    appliedAt: row.applied_at, followUpOn: row.follow_up_on, notes: row.notes,
  }));
  return { rows, total: count };
}

type Event = { status: ApplicationStatus; at: string };
export async function trackerWithHistory(db: DB, userId: string, query: TrackerQuery, offset = 0) {
  const { rows, total } = await trackerPage(db, userId, query, offset, pageSize);
  const events = new Map<string, Event[]>();
  if (rows.length) {
    const { data, error } = await db.from("user_job_events").select("job_id,status,at")
      .eq("user_id", userId).in("job_id", rows.map(row => row.jobId)).order("at", { ascending: false }).limit(500);
    if (error) throw error;
    for (const { job_id, ...event } of data) {
      const history = events.get(job_id) ?? [];
      history.push(event);
      events.set(job_id, history);
    }
  }
  return { rows: rows.map(row => ({ ...row, events: events.get(row.jobId) ?? [] })), total };
}
export type TrackerPage = Awaited<ReturnType<typeof trackerWithHistory>>;

export async function saveTrackerEdit(db: DB, userId: string, row: { jobId: string; updatedAt: string },
  values: { status: ApplicationStatus } | { notes: string }) {
  // The database trigger advances updated_at on every write. Keep its full precision.
  const { data, error } = await db.from("user_jobs").update(values).eq("user_id", userId)
    .eq("job_id", row.jobId).eq("updated_at", row.updatedAt)
    .select("status,applied_at,follow_up_on,notes,updated_at").maybeSingle();
  if (error) throw error;
  return data;
}
