import { FeedBrowser } from "@/components/feed/feed-browser";
import { feedPage, visitTime } from "@/lib/feed-server";
import { feedHref, parseFilters } from "@/lib/feed";
import "@/styles/recommendations.css";
import "@/styles/feed-controls.css";
import { Horizon } from "@/components/shell/horizon";
import { cookies } from "next/headers";
import { createPageClient, getPageViewer } from "@/lib/supabase/server";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function validTimeZone(raw: string | undefined) {
  if (!raw) return null;
  try {
    const value = decodeURIComponent(raw);
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch { return null; }
}

export default async function Home({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const filters = parseFilters(params);
  const jar = await cookies();
  const tz = validTimeZone(jar.get("intrn_tz")?.value) ?? "UTC";
  const visitCookie = jar.get("intrn_lv_s")?.value ?? jar.get("intrn_lv")?.value;
  const [db, { viewer, error }] = await Promise.all([createPageClient(), getPageViewer()]);
  const sessionError = error && error.name !== "AuthSessionMissingError";
  const initial = sessionError ? null : await feedPage(db, filters, viewer?.id ?? null, visitTime(visitCookie)).catch(() => null);
  return <div className="container page feed-page">
    <header className="feed-mast">
      <h1>Internship feed<span>.</span></h1>
      <Horizon />
    </header>
    {initial ? <FeedBrowser key={initial.now} initial={initial} tz={tz} openSearch={params.search === "1"} />
      : <section className="panel feed-empty" role="alert">
        <h2>{sessionError ? "We couldn’t verify your session" : "We couldn’t load the feed"}</h2>
        <a className="btn btn-primary" href={feedHref(filters)}>Try again</a>
      </section>}
  </div>;
}
