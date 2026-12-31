import type { SupabaseClient } from "@supabase/supabase-js";
import { jobKind, postingKind, trackingIdentity } from "./job-kind.ts";
import type { Candidate } from "./recommendation-types";
import type { ApplicationStatus, Database } from "./database.types";

export type Tracking = { jobId: string; status: ApplicationStatus; updatedAt: string } | "multiple";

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

export async function fetchTracking(db: SupabaseClient<Database>, userId: string | null, groups: Pick<Candidate, "identity" | "member_identities" | "kind">[]) {
  const tracked = new Map<string, Tracking>();
  if (!userId) return { tracked, error: null };

  const groupByMember = { internship: new Map<string, string>(), new_grad: new Map<string, string>() };
  for (const group of groups) {
    const members = groupByMember[jobKind(group)];
    for (const member of group.member_identities) members.set(member, group.identity);
  }
  const filters = identityFilters([...groupByMember.internship.keys(), ...groupByMember.new_grad.keys()]);
  const concurrency = 4;
  for (let i = 0; i < filters.length; i += concurrency) {
    const results = await Promise.all(filters.slice(i, i + concurrency).map((filter) =>
      db.from("user_jobs").select("job_id,status,updated_at,jobs!inner(identity)")
        .eq("user_id", userId).filter("jobs.identity", "in", `(${filter})`)
    ));
    for (const { data, error } of results) {
      if (error) return { tracked, error };
      for (const row of data) {
        const kind = postingKind(row.job_id);
        const identity = groupByMember[kind].get(row.jobs.identity);
        if (!identity) continue;
        const key = trackingIdentity(identity, kind);
        // A legacy user can have multiple histories. Never pick one to delete or overwrite.
        tracked.set(key, tracked.has(key) ? "multiple" : { jobId: row.job_id, status: row.status, updatedAt: row.updated_at });
      }
    }
  }
  return { tracked, error: null };
}

// Initial saves reuse existing group history. An update or deletion that no
// longer matches fails so the UI can roll back.
// Unsaving deletes the whole row, so it only proceeds for the exact version the
// UI saw and only while the row holds nothing the user typed or applied.
export function writeTracking(db: SupabaseClient<Database>, userId: string, jobId: string,
  saved: boolean, next: "saved" | "applied" | null, seenUpdatedAt?: string) {
  if (!saved) {
    if (!next) throw new Error("Cannot remove an untracked job");
    return db.rpc("save_job_for_viewer", { p_job_id: jobId, p_status: next, p_viewer_id: userId })
      .select("job_id,updated_at,status").single();
  }
  const table = db.from("user_jobs");
  if (next) {
    return table.update({ status: next }).eq("user_id", userId).eq("job_id", jobId).eq("status", "saved").select("job_id,updated_at").single();
  }
  if (!seenUpdatedAt) throw new Error("Removing a saved job needs the version the page saw");
  return table.delete().eq("user_id", userId).eq("job_id", jobId).eq("status", "saved")
    .eq("updated_at", seenUpdatedAt).is("notes", null).is("applied_at", null).is("follow_up_on", null)
    .select("job_id,updated_at").single();
}
