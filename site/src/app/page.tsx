import { PostingCoverage } from "@/components/feed/posting-coverage";
import { ViewSwitch } from "@/components/feed/recommendation-view";
import { ForYou } from "@/components/feed/for-you";
import "@/styles/recommendations.css";
import { readFeedIndex } from "@/lib/posting-index";
import { Horizon } from "@/components/shell/horizon";
import Link from "next/link";
import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { DEFAULT_FILTERS, feedHref, indexedFeed, fetchCounts, fetchDigest, fetchFeedPage, fetchTopCompanies, hasActiveFilters, parseFilters } from "@/lib/feed";
import { DegreeTabs } from "@/components/feed/degree-tabs";
import { FilterBar } from "@/components/feed/filter-bar";
import { Digest } from "@/components/feed/digest";
import { FeedList } from "@/components/feed/feed-list";
import { VisitTracker } from "@/components/feed/visit-tracker";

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
  const lastVisitValue = Number(visitCookie);
  const now = Date.now();
  // Client-written cookie: ignore anything that isn't a past timestamp.
  const lastVisit = Number.isFinite(lastVisitValue) && lastVisitValue > 0 && lastVisitValue <= now ? lastVisitValue : null;

  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  // A signed-out visitor has no session; getUser() reports that as AuthSessionMissingError. Only real auth failures are errors.
  const sessionError = authError && authError.name !== "AuthSessionMissingError";
  const userId = user?.id ?? null;
  const masthead = <>
    <header className="feed-mast">
      <h1>Internship feed<span>.</span></h1>
      <Horizon />
    </header>
    <ViewSwitch filters={filters} />
  </>;
  if (filters.forYou) {
    return <div className="container page feed-page">
      {masthead}
      <ForYou db={supabase} filters={filters} userId={userId} sessionError={Boolean(sessionError)}
        now={now} tz={tz} openSearch={params.search === "1"} />
    </div>;
  }
  const topCompanies = await fetchTopCompanies(supabase, userId);
  const { index, closed } = await readFeedIndex(now);
  const base = { closed, now, topCompanies, listings: index?.jobs };
  const filtered = Boolean(filters.pay || filters.sponsor);
  const matches = filtered && index ? await indexedFeed(supabase, filters, { ...base, lastVisit })
    .catch(error => { console.error("Posting filter query failed", error); return null; }) : null;
  const ctx = { ...base, matchIds: matches?.matchIds };
  const [page, counts, digest] = await Promise.all([
    fetchFeedPage(supabase, filters, { ...ctx, userId }),
    filtered ? matches?.counts ?? { bs: null, grad: null, newSince: null } : fetchCounts(supabase, filters, { ...ctx, lastVisit }),
    hasActiveFilters(filters) ? null : fetchDigest(supabase, { ...ctx, level: filters.level, since: lastVisit ?? now - 86_400_000 }),
  ]);
  const error = sessionError ? "We couldn’t verify your session. Refresh the page and try again." : filtered && !matches
    ? "Posting filters are unavailable. Clear filters to browse all roles." : page.error;
  const loginHref = `/login?next=${encodeURIComponent(feedHref(filters))}`;
  const total = counts[filters.level];

  return <div className="container page feed-page">
    {masthead}
    <DegreeTabs filters={filters} bs={counts.bs} grad={counts.grad} />
    <FilterBar indexed={Boolean(index)} key={`${filters.q}|${filters.loc}`} filters={filters} signedIn={Boolean(user)} openSearch={params.search === "1"} />
    {index && <PostingCoverage filters={filters} checked={index.checked} total={index.total} />}
    <div className="feed-layout">
    {digest && <Digest entries={digest.companies} total={digest.total} filters={filters} signedIn={Boolean(user)} sinceVisit={Boolean(lastVisit)} loginHref={loginHref} />}
    <div className="results">
    {error
      ? <section className="panel feed-empty" role="alert"><h2>Something went wrong</h2><p>{error}</p>{filtered && !matches
        ? <Link className="btn btn-primary" href={feedHref(filters, { pay: false, sponsor: "" })}>Remove posting filters</Link>
        : <Link className="btn btn-primary" href={feedHref(filters)}>Try again</Link>}</section>
      : page.rows.length === 0
        ? <section className="panel feed-empty"><h2>No roles match these filters</h2><p>Try a longer posted window or fewer categories.</p>{hasActiveFilters(filters) && <Link className="btn" href={feedHref(DEFAULT_FILTERS, { level: filters.level })}>Clear filters</Link>}</section>
        : <FeedList closed={closed} listings={ctx.listings} matchIds={ctx.matchIds} key={`${feedHref(filters)}|${now}`} initialRows={page.rows} initialHasMore={page.hasMore} filters={filters} total={total} userId={userId} topCompanies={topCompanies} now={now} tz={tz} lastVisit={lastVisit} newCount={counts.newSince} loginHref={loginHref} />}
    </div>
    </div>
    <VisitTracker serverTz={tz} />
  </div>;
}
