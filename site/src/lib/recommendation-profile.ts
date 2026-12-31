import type { SupabaseClient } from "@supabase/supabase-js";
import { postingKind } from "./job-kind.ts";
import type { Database, JobKind } from "./database.types";
import type { Preferences, Profile } from "./recommendation-types";

const PAGE_SIZE = 1000;

export async function loadProfile(db: SupabaseClient<Database>, userId: string, topCompanies: string[], kind: JobKind = "internship"): Promise<Profile> {
  const { data: preferences, error: preferencesError } = await db.from("user_preferences")
    .select("roles,locations,terms,exclude_roles,categories,keep_unknown_terms,only_top_companies")
    .eq("user_id", userId).maybeSingle();
  if (preferencesError) throw new Error(`Could not load user preferences: ${preferencesError.message}`);
  if (!preferences) throw new Error("User preferences are missing");

  const jobs: { job_id: string; status: string; jobs: { identity: string; title: string | null; category: string | null } }[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await db.from("user_jobs")
      .select("job_id,status,jobs!inner(identity,title,category)")
      .eq("user_id", userId).order("job_id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Could not load tracked jobs: ${error.message}`);
    jobs.push(...data);
    if (data.length < PAGE_SIZE) break;
  }

  const tracked = new Set<string>();
  const saved = new Map<string, { title: string; category: string | null }>();
  for (const row of jobs) {
    if (postingKind(row.job_id) !== kind) continue;
    tracked.add(row.jobs.identity);
    if (row.status === "saved") {
      saved.set(row.jobs.identity, { title: row.jobs.title ?? "", category: row.jobs.category });
    }
  }
  return { preferences: preferences as Preferences, topCompanies: [...new Set(topCompanies)], tracked, saved: [...saved.values()] };
}
