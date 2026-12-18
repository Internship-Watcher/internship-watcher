import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApplicationStatus, Database } from "./database.types";

export type Tracking = { jobId: string; status: ApplicationStatus } | "multiple";

// Identity can contain a full URL. Quote each PostgREST list element and bound
// the encoded length so one page of long URLs doesn't produce an oversized GET.
export function identityFilters(identities: string[]) {
  const filters: string[] = [];
  let parts: string[] = [];
  let length = 0;
  for (const identity of new Set(identities)) {
    const part = JSON.stringify(identity);
    const size = encodeURIComponent(part).length + 3;
    if (length + size > 5500 && parts.length) {
      filters.push(parts.join(","));
      parts = [];
      length = 0;
    }
    parts.push(part);
    length += size;
  }
  if (parts.length) filters.push(parts.join(","));
  return filters;
}

export async function fetchTracking(db: SupabaseClient<Database>, userId: string | null, identities: string[]) {
  const tracked = new Map<string, Tracking>();
  if (!userId) return { tracked, error: null };

  const results = await Promise.all(identityFilters(identities).map((filter) =>
    db.from("user_jobs").select("job_id,status,jobs!inner(identity)")
      .eq("user_id", userId).filter("jobs.identity", "in", `(${filter})`)
  ));
  for (const { data, error } of results) {
    if (error) return { tracked, error };
    for (const row of data) {
      const key = row.jobs.identity;
      // A legacy user can have multiple histories. Never pick one to delete or overwrite.
      tracked.set(key, tracked.has(key) ? "multiple" : { jobId: row.job_id, status: row.status });
    }
  }
  return { tracked, error: null };
}

// Never overwrite a newer status from another tab. A conflicting insert or
// a saved row that no longer matches must fail so the UI can roll back.
export function writeTracking(db: SupabaseClient<Database>, userId: string, jobId: string,
  saved: boolean, next: "saved" | "applied" | null) {
  const table = db.from("user_jobs");
  if (!saved) {
    if (!next) throw new Error("Cannot remove an untracked job");
    return table.insert({ user_id: userId, job_id: jobId, status: next });
  }
  const query = next ? table.update({ status: next }) : table.delete();
  return query.eq("user_id", userId).eq("job_id", jobId).eq("status", "saved").select("job_id").single();
}
