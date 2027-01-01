import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApplicationStatus, Database } from "./database.types";
import { postingKind, trackingIdentity } from "./job-kind.ts";
import { identityFilters } from "./feed-tracking.ts";
import { statuses } from "./utils.ts";

type DB = SupabaseClient<Database>;
const columns = {
  company: "jobs(company)", title: "jobs(title)", status: "status",
  appliedAt: "applied_at", updatedAt: "updated_at", followUpOn: "follow_up_on", notes: "notes",
};
export type SortKey = keyof typeof columns;
export type PostingFilter = "all" | "open" | "closed";
export type TrackerQuery = { filter: ApplicationStatus | "all"; posting?: PostingFilter; sort: SortKey; ascending: boolean };
export const defaultQuery: TrackerQuery = { filter: "all", sort: "updatedAt", ascending: false };
const pageSize = 100;
// The company's own boards, as in the feed_jobs view.
const BOARD_SOURCES = new Set(["greenhouse", "lever", "ashby", "workday", "smartrecruiters", "oracle"]);
type Copy = Pick<Database["public"]["Tables"]["jobs"]["Row"], "identity" | "id" | "source" | "url" | "first_seen" | "last_seen" | "closed_at">;

/** The feed's rule for one identity: whether it is closed, and the open copy it would show. */
function postingState(copies: Copy[]) {
  const latest = (list: Copy[]) => list.reduce((time, copy) => Math.max(time, Date.parse(copy.last_seen)), -Infinity);
  const boards = copies.filter(copy => BOARD_SOURCES.has(copy.source));
  const closedBoards = boards.filter(copy => copy.closed_at !== null);
  // A closed board wins over aggregate listings, unless an open board copy was seen after it.
  const closedByBoard = closedBoards.length > 0 && !(latest(boards.filter(copy => copy.closed_at === null)) > latest(closedBoards));
  const rank = (copy: Copy) => BOARD_SOURCES.has(copy.source) ? 0 : 1;
  const [preferred] = copies.filter(copy => copy.closed_at === null).sort((a, b) =>
    rank(a) - rank(b) || Date.parse(a.first_seen) - Date.parse(b.first_seen) || (a.id < b.id ? -1 : 1));
  return closedByBoard || !preferred ? { closed: true, url: null } : { closed: false, url: preferred.url };
}

export function isWholeTracker(query: TrackerQuery) {
  return query.filter === "all" && (query.posting ?? "all") === "all";
}

export async function trackerStatusCounts(db: DB, userId: string) {
  const counts = Object.fromEntries(statuses.map(status => [status, 0])) as Record<ApplicationStatus, number>;
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const { data, error } = await db.from("user_jobs").select("status")
      .eq("user_id", userId).order("job_id").range(offset, offset + size - 1);
    if (error) throw error;
    for (const row of data) counts[row.status]++;
    if (data.length < size) return counts;
  }
}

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

    const copies = new Map<string, Copy[]>();
    for (const filter of identityFilters(data.map(row => row.jobs.identity))) {
      let start = 0;
      for (;;) {
        const { data: page, error: copiesError } = await db.from("jobs")
          .select("identity,id,source,url,first_seen,last_seen,closed_at")
          .filter("identity", "in", `(${filter})`)
          .order("id").range(start, start + batchSize - 1);
        if (copiesError) throw copiesError;
        for (const copy of page) {
          const key = trackingIdentity(copy.identity, postingKind(copy.id));
          const group = copies.get(key);
          if (group) group.push(copy);
          else copies.set(key, [copy]);
        }
        if (page.length < batchSize) break;
        start += page.length;
      }
    }
    for (const row of data) {
      const known = copies.get(trackingIdentity(row.jobs.identity, postingKind(row.job_id)));
      const state = known ? postingState(known) : null;
      const postingClosed = state ? state.closed : row.jobs.closed_at !== null;
      if (filtered && postingClosed !== (query.posting === "closed")) continue;
      if (!filtered || (total >= offset && total < offset + limit)) {
        rows.push({ company: row.jobs.company, title: row.jobs.title, url: state?.url ?? row.jobs.url,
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

export async function removeTrackedJob(db: DB, userId: string, row: { jobId: string; updatedAt: string }) {
  const { data, error } = await db.rpc("remove_tracked_job", {
    p_viewer_id: userId,
    p_job_id: row.jobId,
    p_updated_at: row.updatedAt,
  });
  if (error) throw error;
  return data;
}

type TrackerEdit = { status: ApplicationStatus } | { notes: string }
  | { appliedOn: string | null } | { followUpOn: string | null };

/** A date the user can fix. Its message is safe to show as written. */
export class TrackerDateError extends Error {}

function validateTrackerDate(value: string | null, label: string) {
  if (value === null) return;
  const date = new Date(`${value}T12:00:00Z`);
  if (!/^(20\d{2}|2100)-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime())
    || date.toISOString().slice(0, 10) !== value) {
    throw new TrackerDateError(`Enter a valid ${label} date between 2000 and 2100.`);
  }
}

function appliedTimestamp(value: string | null) {
  if (value === null) return null;
  validateTrackerDate(value, "applied");
  const noon = new Date(`${value}T12:00:00`);
  if (noon.getDate() !== Number(value.slice(8))) {
    throw new TrackerDateError("Enter a valid applied date in your time zone.");
  }
  const endOfToday = new Date().setHours(23, 59, 59, 999);
  if (noon.getTime() > endOfToday) throw new TrackerDateError("The applied date cannot be in the future.");
  return noon.toISOString();
}

export async function saveTrackerEdit(db: DB, userId: string, row: { jobId: string; updatedAt: string },
  values: TrackerEdit) {
  let write: Database["public"]["Tables"]["user_jobs"]["Update"];
  if ("appliedOn" in values) {
    write = { applied_at: appliedTimestamp(values.appliedOn) };
  } else if ("followUpOn" in values) {
    validateTrackerDate(values.followUpOn, "follow-up");
    write = { follow_up_on: values.followUpOn };
  } else {
    // A cleared note is stored as null, so an empty note never blocks unsaving the job.
    write = "notes" in values && !values.notes.trim() ? { notes: null } : values;
  }
  // The database trigger advances updated_at on every write. Keep its full precision.
  const { data, error } = await db.from("user_jobs").update(write).eq("user_id", userId)
    .eq("job_id", row.jobId).eq("updated_at", row.updatedAt)
    .select("status,applied_at,follow_up_on,notes,updated_at").maybeSingle();
  if (error) throw error;
  return data;
}
