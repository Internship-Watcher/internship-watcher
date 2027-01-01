import { redirect } from "next/navigation";
import { createPageClient, getPageViewer } from "@/lib/supabase/server";
import { sessionUnavailable } from "@/lib/supabase/viewer";
import { PrivateViewer } from "@/components/private-viewer";
import { SessionError } from "@/components/session-error";
import { TrackerTable } from "@/components/tracker/tracker-table";
import { defaultQuery, trackerStatusCounts, trackerWithHistory } from "@/lib/tracker";
import "@/styles/tracker.css";

export default async function Tracker() {
  const [db, { viewer: user, error }] = await Promise.all([createPageClient(), getPageViewer()]);
  if (sessionUnavailable(error)) return <div className="container page tr-page"><SessionError href="/tracker" /></div>;
  if (!user) redirect("/login?next=%2Ftracker");

  const [page, counts] = await Promise.all([
    trackerWithHistory(db, user.id, defaultQuery),
    trackerStatusCounts(db, user.id),
  ]);
  return <PrivateViewer key={user.id} userId={user.id}>
    <div className="container page tr-page">
      <TrackerTable initialPage={page} userId={user.id}
        initialStatusCounts={counts} />
    </div>
  </PrivateViewer>;
}
