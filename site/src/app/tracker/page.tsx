import { createClient } from "@/lib/supabase/server";
import { TrackerTable } from "@/components/tracker/tracker-table";
import { defaultQuery, trackerWithHistory } from "@/lib/tracker";
import { statuses } from "@/lib/utils";
import type { ApplicationStatus } from "@/lib/database.types";
import "@/styles/tracker.css";

export default async function Tracker() {
  const db = await createClient();
  const { data: { user }, error } = await db.auth.getUser();
  if (error) throw error;
  if (!user) return null;

  const [page, counts] = await Promise.all([
    trackerWithHistory(db, user.id, defaultQuery),
    Promise.all(statuses.map(async status => {
      const result = await db.from("user_jobs").select("job_id", { count: "exact", head: true })
        .eq("user_id", user.id).eq("status", status);
      if (result.error) throw result.error;
      return [status, result.count] as const;
    })),
  ]);
  return <div className="container page tr-page">
    <TrackerTable initialPage={page} userId={user.id}
      initialStatusCounts={Object.fromEntries(counts) as Record<ApplicationStatus, number>} />
  </div>;
}
