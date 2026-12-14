// Public status page Worker. It renders the pinger's public-safe GET /status.json
// (see README.md for the contract). It holds no GitHub or Supabase credentials.

const STATES = ["operational", "degraded", "outage", "unknown"];
const DAYS = 30;
const FRESH_MS = 60_000;
const STALE_OK_MS = 6 * 60 * 60_000;
const STATE_LABEL = {
  operational: "Operational", degraded: "Degraded", outage: "Outage", unknown: "No data",
};

let memory = null; // { at, data }
export function _resetMemoryCache() { memory = null; }

const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
const state = (v) => (STATES.includes(v) ? v : "unknown");
const iso = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);
const id = (v) => str(v, 64).replace(/[^A-Za-z0-9_.-]/g, "");

export function sanitize(raw) {
  if (!raw || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.components)) {
    throw new Error("unsupported status payload");
  }
  const components = raw.components.slice(0, 30).map((c) => ({
    id: id(c?.id), name: str(c?.name, 80), state: state(c?.state),
    last_run_at: iso(c?.last_run_at), last_success_at: iso(c?.last_success_at),
    detail: str(c?.detail, 160),
  })).filter((c) => c.id);
  const days = {};
  for (const c of components) {
    const list = Array.isArray(raw.days?.[c.id]) ? raw.days[c.id].slice(-DAYS) : [];
    days[c.id] = list.map(state);
  }
  const inc = (i) => ({
    id: id(i?.id), component: id(i?.component), title: str(i?.title, 160),
    started_at: iso(i?.started_at), resolved_at: iso(i?.resolved_at),
  });
  const src = raw.sources;
  return {
    version: 1,
    generated_at: iso(raw.generated_at),
    components, days,
    sources: src && Number.isFinite(src.total) ? {
      ok: Math.max(0, Number(src.ok) || 0), total: Math.max(0, Number(src.total)),
      failing: Array.isArray(src.failing) ? src.failing.slice(0, 20).map((s) => str(s, 80)) : [],
    } : null,
    incidents: {
      open: Array.isArray(raw.incidents?.open) ? raw.incidents.open.slice(0, 20).map(inc) : [],
      recent: Array.isArray(raw.incidents?.recent) ? raw.incidents.recent.slice(0, 20).map(inc) : [],
    },
  };
}

export async function loadStatus(env, { now = Date.now() } = {}) {
  if (memory && now - memory.at < FRESH_MS) return { data: memory.data, stale: false };
  let error = null;
  if (env.STATUS_URL) {
    try {
      const res = await fetch(env.STATUS_URL, {
        headers: { Accept: "application/json", "User-Agent": "internship-watcher-status" },
        signal: globalThis.AbortSignal?.timeout?.(10_000),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = sanitize(await res.json());
      memory = { at: now, data };
      return { data, stale: false };
    } catch (e) { error = e; }
  }
  if (memory && now - memory.at < STALE_OK_MS) return { data: memory.data, stale: true };
  return { data: null, stale: false, error: error ? String(error.message || error) : "STATUS_URL not set" };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ago(ts, now) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((now - Date.parse(ts)) / 1000));
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function overall(data) {
  const states = data.components.map((c) => c.state);
  if (states.includes("outage")) {
    return states.every((s) => s === "outage") ? ["outage", "Major outage"] : ["outage", "Partial outage"];
  }
  if (states.includes("degraded") || data.incidents.open.length) return ["degraded", "Degraded performance"];
  return ["operational", "All systems operational"];
}

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#14171f;--mut:#667085;--line:#e4e7ec;--ok:#12b76a;--warn:#f79009;--bad:#f04438;--none:#d0d5dd}
@media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#171b22;--fg:#eef0f4;--mut:#98a2b3;--line:#262c36;--none:#3a4250}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:22px;margin:0 0 16px}
.banner{padding:16px 20px;border-radius:12px;color:#fff;font-weight:600;margin-bottom:20px}
.banner.operational{background:var(--ok)}.banner.degraded{background:var(--warn)}.banner.outage{background:var(--bad)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
.name{font-weight:600}.mut{color:var(--mut);font-size:13px}
.pill{font-size:12px;font-weight:600;padding:2px 10px;border-radius:99px;border:1px solid var(--line)}
.pill.operational{color:var(--ok)}.pill.degraded{color:var(--warn)}.pill.outage{color:var(--bad)}.pill.unknown{color:var(--mut)}
.bar{display:flex;gap:2px;margin:12px 0 4px}.day{flex:1;height:26px;border-radius:3px;background:var(--none)}
.day.operational{background:var(--ok)}.day.degraded{background:var(--warn)}.day.outage{background:var(--bad)}
h2{font-size:16px;margin:28px 0 10px}ul{margin:0;padding-left:18px}
.stale{color:var(--warn);font-size:13px;margin-bottom:12px}`;

export function renderPage(data, { now = Date.now(), stale = false } = {}) {
  const [level, label] = overall(data);
  const comps = data.components.map((c) => {
    const days = data.days[c.id] || [];
    const padded = [...Array(Math.max(0, DAYS - days.length)).fill("unknown"), ...days];
    const bar = padded.map((s, i) => `<span class="day ${s}" title="${DAYS - 1 - i} days ago: ${STATE_LABEL[s]}"></span>`).join("");
    return `<section class="card"><div class="row"><span class="name">${esc(c.name)}</span>
<span class="pill ${c.state}">${STATE_LABEL[c.state]}</span></div>
<div class="bar" role="img" aria-label="Last ${DAYS} days">${bar}</div>
<div class="row mut"><span>${DAYS} days ago</span><span>today</span></div>
<div class="mut">Last run ${esc(ago(c.last_run_at, now))} · last success ${esc(ago(c.last_success_at, now))}${c.detail ? ` · ${esc(c.detail)}` : ""}</div></section>`;
  }).join("\n");
  const src = data.sources ? `<section class="card"><div class="row"><span class="name">Job sources</span>
<span class="pill ${data.sources.ok === data.sources.total ? "operational" : "degraded"}">${data.sources.ok} / ${data.sources.total} healthy</span></div>
${data.sources.failing.length ? `<div class="mut">Failing: ${data.sources.failing.map(esc).join(", ")}</div>` : ""}</section>` : "";
  const li = (i) => `<li>${esc(i.title)} <span class="mut">(${esc(i.component)}, ${esc(ago(i.started_at, now))}${i.resolved_at ? ", resolved" : ""})</span></li>`;
  const open = data.incidents.open.length ? `<ul>${data.incidents.open.map(li).join("")}</ul>` : `<div class="mut">No open incidents.</div>`;
  const recent = data.incidents.recent.length ? `<h2>Recent incidents</h2><ul>${data.incidents.recent.map(li).join("")}</ul>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Internship Watcher status</title><meta name="robots" content="noindex"><style>${CSS}</style></head><body><main>
<h1>Internship Watcher status</h1>
<div class="banner ${level}">${label}</div>
${stale ? `<div class="stale">Showing cached data; the status feed is unreachable.</div>` : ""}
${comps}
${src}
<h2>Open incidents</h2>${open}${recent}
<p class="mut">Updated ${esc(ago(data.generated_at, now))}.</p>
</main></body></html>`;
}

const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const { pathname } = new URL(request.url);
    if (pathname !== "/" && pathname !== "/api/status") return new Response("Not found", { status: 404 });
    const { data, stale } = await loadStatus(env);
    const cache = { "Cache-Control": "public, max-age=60" };
    if (!data) {
      return new Response(pathname === "/" ? "<!doctype html><title>Status unavailable</title><p>Status is temporarily unavailable." : '{"error":"unavailable"}', {
        status: 503,
        headers: { ...SECURITY, "Content-Type": pathname === "/" ? "text/html; charset=utf-8" : "application/json", "Cache-Control": "no-store" },
      });
    }
    if (pathname === "/api/status") {
      return Response.json({ ...data, stale }, { headers: { ...SECURITY, ...cache } });
    }
    return new Response(renderPage(data, { stale }), {
      headers: { ...SECURITY, ...cache, "Content-Type": "text/html; charset=utf-8" },
    });
  },
};
