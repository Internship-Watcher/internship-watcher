import { redirect } from "next/navigation";
import { createPageClient, getPageViewer } from "@/lib/supabase/server";
import { sessionUnavailable } from "@/lib/supabase/viewer";
import { SessionError } from "@/components/session-error";
import { TrackerTable } from "@/components/tracker/tracker-table";
import { defaultQuery, trackerWithHistory } from "@/lib/tracker";
import { statuses } from "@/lib/utils";
import type { ApplicationStatus } from "@/lib/database.types";
import "@/styles/tracker.css";

export default async function Tracker() {
  const [db, { viewer: user, error }] = await Promise.all([createPageClient(), getPageViewer()]);
  if (sessionUnavailable(error)) return <div className="container page tr-page"><SessionError href="/tracker" /></div>;
  if (!user) redirect("/login?next=%2Ftracker");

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
