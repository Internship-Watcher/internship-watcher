import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { createPageClient } from "@/lib/supabase/server";
import { expireStatus, overallStatus, parseStatus, type ComponentState, type StatusSnapshot } from "@/lib/ops";
import { StatusRefresh } from "@/components/ops/status-refresh";

export const metadata: Metadata = { title: "System status · INTRN", robots: { index: false, follow: false } };

const DEFAULT_URL = "https://internship-pinger.avynarra.workers.dev/status.json";
const HEADLINE: Record<ComponentState, [string, string]> = {
  operational: ["All systems operational", "Everything is running normally."],
  degraded: ["Some systems are degraded", "Listings stay available; some updates may be late."],
  outage: ["Part of the system is down", "We’re aware of it. Existing listings remain available."],
  unknown: ["Status is being confirmed", "Some checks haven’t reported recently."],
};
const LABEL: Record<ComponentState, string> = { operational: "Operational", degraded: "Degraded", outage: "Outage", unknown: "Unknown" };

async function load(): Promise<StatusSnapshot | null> {
  try {
    const res = await fetch(process.env.STATUS_JSON_URL ?? DEFAULT_URL, { next: { revalidate: 60 }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const snapshot = parseStatus(await res.json());
    return snapshot && expireStatus(snapshot, Date.now());
  } catch { return null; }
}

const when = (iso: string | null) => iso ? <time dateTime={iso}>{iso.slice(0, 10)} {iso.slice(11, 16)} UTC</time> : "–";

/** For site owners only, like /analytics. Everyone else gets a 404. */
export default async function Status() {
  const db = await createPageClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) redirect("/login?next=%2Fstatus");
  const { data: owner, error } = await db.rpc("is_site_owner");
  if (error) throw error;
  if (!owner) notFound();
  return <><StatusRefresh /><StatusContent /></>;
}

async function StatusContent() {
  const snapshot = await load();
  if (!snapshot) return <div className="container page ops-page">
    <div className="ops-head"><div><div className="ops-eyebrow">INTRN / System health</div><h1>System status</h1></div></div>
    <section className="ops-panel ops-unavailable" role="status"><h2>Status temporarily unavailable</h2><p className="muted">We couldn’t reach the monitor just now. This page will retry automatically.</p></section>
  </div>;

  const state = overallStatus(snapshot.components);
  const healthy = snapshot.components.filter((c) => c.state === "operational").length;
  const [title, sub] = HEADLINE[state];
  return <div className="container page ops-page">
    <div className="ops-head">
      <div><div className="ops-eyebrow">INTRN / System health</div><h1>{state === "operational" ? "Good things are running." : "System status"}</h1><p className="muted">A look behind the listings. Every source, every refresh.</p></div>
      <small>{snapshot.generatedAt ? <>Snapshot · {when(snapshot.generatedAt)}</> : null}</small>
    </div>
    <section className="ops-banner" data-state={state} aria-label="Overall status">
      <span className="ops-check" aria-hidden="true">{state === "operational" ? "✓" : "!"}</span>
      <div><h2>{title}</h2><p className="muted">{sub}</p></div>
      <span className="ops-badge">{healthy} / {snapshot.components.length} HEALTHY</span>
    </section>
    <div className="ops-section-head"><h2>Infrastructure</h2><small>Latest check{snapshot.lastCheckAt ? <> · {when(snapshot.lastCheckAt)}</> : null}</small></div>
    <section className="ops-panel ops-components" aria-label="System components">
      {snapshot.components.map((c) => <article className="ops-component" data-state={c.state} key={c.id}>
        <div className="ops-card-head"><h3>{c.name}</h3><span className="ops-state"><span className="ops-dot" />{LABEL[c.state]}</span></div>
        <div className="ops-timings"><span>Last run<strong>{when(c.lastRunAt)}</strong></span><span>Last success<strong>{when(c.lastSuccessAt)}</strong></span></div>
        {c.detail ? <p className="ops-detail">{c.detail}{c.stale ? " · stale" : ""}</p> : null}
      </article>)}
    </section>
    <p className="ops-footnote">The pipeline is triggered every 10 minutes; GitHub scheduling is best effort, not a freshness guarantee.</p>
  </div>;
}
