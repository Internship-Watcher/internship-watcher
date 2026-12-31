import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createPageClient } from "@/lib/supabase/server";
import { analyticsSummary, productMetrics, type Totals } from "@/lib/ops-data";
import { RANGES, delta, fillBuckets, formatBucket, formatCount, formatDuration, formatPercent, parseRange, rangeWindow, sessionDelta, sessionValue, type Delta } from "@/lib/ops";
import { queryText } from "@/lib/utils";
import { BarChart, Heatmap, RankList, bucketLabels } from "@/components/ops/charts";
import { RankedTabs } from "@/components/ops/ranked-tabs";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Analytics · INTRN", robots: { index: false, follow: false } };

function Metric({ label, value, change, compare }: { label: string; value: string; change?: Delta; compare: string }) {
  return <article className="ops-panel ops-metric"><h3 className="muted">{label}</h3><div className="ops-value">{value}</div>
    {change ? <span className="ops-delta" data-tone={change.tone}>{change.text}</span> : null}<span className="ops-compare">{compare}</span></article>;
}

export default async function Analytics({ searchParams }: { searchParams: Promise<{ range?: string | string[] }> }) {
  const range = parseRange(queryText((await searchParams).range));
  const db = await createPageClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/analytics?range=${range}`)}`);

  const { from, to, bucket } = rangeWindow(range);
  let summary, product;
  try {
    [summary, product] = await Promise.all([analyticsSummary(db, from, to, bucket), productMetrics(db)]);
  } catch (error) {
    if (error instanceof Error && /forbidden/i.test(error.message)) notFound();
    throw error;
  }
  const prev: Totals = summary.prev;
  const vs = `vs previous ${range}`;
  // Zero-fill quiet buckets so bars keep their position in time.
  const series = fillBuckets(summary.series, from, to, bucket, { views: 0, visitors: 0 });
  const labels = bucketLabels(series, bucket);
  const fmtDate = (iso: string) => formatBucket(iso, "day");
  const jobs = fillBuckets(product.new_jobs_per_day ?? [], new Date(Date.parse(to) - 30 * 86_400_000).toISOString(), to, "day", { n: 0 });
  const tabs = [
    { id: "pages", label: "Pages", rows: summary.pages }, { id: "entry", label: "Entry", rows: summary.entry_pages },
    { id: "exit", label: "Exit", rows: summary.exit_pages }, { id: "referrers", label: "Referrers", rows: summary.referrers },
    { id: "countries", label: "Countries", rows: summary.countries }, { id: "devices", label: "Devices", rows: summary.devices },
    { id: "browsers", label: "Browsers", rows: summary.browsers }, { id: "os", label: "OS", rows: summary.os },
  ];
  const newJobsTotal = jobs.reduce((a, r) => a + r.n, 0);

  return <div className="container page ops-page">
    <div className="ops-head">
      <div><div className="ops-eyebrow">INTRN / Analytics</div><h1>A little more momentum.</h1><p className="muted">{fmtDate(from)} – {fmtDate(to)}, {new Date(to).getUTCFullYear()} · UTC</p></div>
      <nav className="ops-range" aria-label="Date range">{RANGES.map((r) => <Link key={r} href={`/analytics?range=${r}`} aria-current={r === range ? "true" : undefined}>{r}</Link>)}</nav>
    </div>
    <div className="ops-metrics">
      <Metric label="Visitor-days" value={formatCount(summary.visitors)} change={delta(summary.visitors, prev.visitors)} compare={vs} />
      <Metric label="Visits" value={formatCount(summary.visits)} change={delta(summary.visits, prev.visits)} compare={vs} />
      <Metric label="Views" value={formatCount(summary.views)} change={delta(summary.views, prev.views)} compare={vs} />
      <Metric label="Bounce rate" value={formatPercent(sessionValue(summary.bounce_rate, summary.visits))} change={sessionDelta(summary.bounce_rate, prev.bounce_rate, summary.visits, prev.visits, "points", true)} compare={vs} />
      <Metric label="Visit duration" value={formatDuration(sessionValue(summary.avg_duration_s, summary.visits))} change={sessionDelta(summary.avg_duration_s, prev.avg_duration_s, summary.visits, prev.visits)} compare={vs} />
    </div>
    <p className="ops-footnote">Daily visitor estimates reset at midnight UTC. Visits end after 30 minutes of inactivity or at the daily reset. Duration spans the first to last page view.</p>
    <section className="ops-panel">
      <div className="ops-card-head"><div><h2>Traffic over time</h2><small>{bucket === "hour" ? "Hourly" : "Daily"} totals · UTC</small></div>
        <div className="ops-legend"><span>Views</span><span className="secondary">Daily visitor IDs</span></div></div>
      <BarChart id="traffic" labels={labels} label={`Traffic: ${formatCount(summary.views)} views and ${formatCount(summary.visitors)} visitor-days`}
        series={[{ name: "views", className: "primary", values: series.map((r) => r.views) }, { name: "visitors", className: "secondary", values: series.map((r) => r.visitors) }]} />
    </section>
    <div className="ops-section-head"><h2>A closer look</h2><small>Traffic breakdown · {range}</small></div>
    <div className="ops-grid">
      <RankedTabs tabs={tabs} />
      <section className="ops-panel"><div className="ops-card-head"><h2>When people visit</h2><small>Visitor-days · UTC</small></div><Heatmap rows={summary.heatmap} /></section>
    </div>
    <section className="ops-product">
      <div className="ops-section-head"><div><div className="ops-eyebrow">Beyond the pageview</div><h1>From browsing to applying.</h1><p className="muted">The opportunities we surface. The next steps people take.</p></div></div>
      <div className="ops-metrics">
        <Metric label="Open feed jobs" value={formatCount(product.open_jobs_by_source?.reduce((a, r) => a + r.n, 0))} compare="deduplicated · 45 days" />
        <Metric label="Sign-ups" value={formatCount(product.signups?.last_7d)} compare={`last 7d · ${formatCount(product.signups?.total)} total`} />
        <Metric label="Jobs saved" value={formatCount(product.tracker?.saved)} compare="current tracker status" />
        <Metric label="Marked applied" value={formatCount(product.tracker?.applied)} compare="current tracker status" />
      </div>
      <div className="ops-grid">
        <section className="ops-panel"><div className="ops-card-head"><div><h2>New source records per day</h2><small>{formatCount(newJobsTotal)} new in the last 30 days</small></div><span className="ops-badge">LAST 30D</span></div>
          <BarChart id="jobs" labels={jobs.map((r) => formatBucket(r.t, "day"))} label={`New source records per day, ${formatCount(newJobsTotal)} in 30 days`} series={[{ name: "source records", className: "primary", values: jobs.map((r) => r.n) }]} />
          <p className="ops-footnote">Raw source records by first seen date, including duplicates and closed jobs.</p></section>
        <section className="ops-panel"><div className="ops-card-head"><h2>Open feed jobs by source</h2><small>Jobs</small></div><RankList rows={(product.open_jobs_by_source ?? []).map((r) => ({ key: r.key, n: r.n }))} field="n" /></section>
      </div>
      <p className="ops-footnote">Saved and applied are totals of what people marked in the tracker, not verified applications.</p>
    </section>
  </div>;
}
