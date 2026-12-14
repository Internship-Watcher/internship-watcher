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
:root,:root[data-theme=dark]{color-scheme:dark;--bg:#111214;--panel:#191A1E;--raised:#22232A;--border:#303137;--text:#F7F6F3;--muted:#B3B5C0;--tag:#27282F;--accent:#FF783D;--accent-text:#FF9466;--ok:#8DBF8B;--warn:#E5B567;--bad:#E07A6E;--none:#2B2C33;--shadow:0 8px 24px #0008}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]){color-scheme:light;--bg:#F7F6F3;--panel:#FFFFFF;--raised:#F5F1E6;--border:#E3DDD2;--text:#111214;--muted:#5E5952;--tag:#F2EDE3;--accent-text:#B8431A;--ok:#3F7A3D;--warn:#9A6A12;--bad:#B3402F;--none:#E9E4D8;--shadow:0 8px 24px #0002}}
:root[data-theme=light]{color-scheme:light;--bg:#F7F6F3;--panel:#FFFFFF;--raised:#F5F1E6;--border:#E3DDD2;--text:#111214;--muted:#5E5952;--tag:#F2EDE3;--accent-text:#B8431A;--ok:#3F7A3D;--warn:#9A6A12;--bad:#B3402F;--none:#E9E4D8;--shadow:0 8px 24px #0002}
*{box-sizing:border-box}html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.mono,time,.num{font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
.muted,.mut{color:var(--muted)}
header{border-bottom:1px solid var(--border)}
.wrap{max-width:880px;margin:0 auto;padding:0 20px}
header .wrap{height:56px;display:flex;align-items:center;gap:10px}
.brand{display:flex;align-items:center;gap:6px}.word{font-size:20px;font-weight:700;letter-spacing:-.045em}
.sub{color:var(--muted);font-size:13px;padding-left:10px;margin-left:4px;border-left:1px solid var(--border)}
.sp{flex:1}.live{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--muted)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ok);animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.35}}@media (prefers-reduced-motion:reduce){.dot{animation:none}}
main.wrap{padding-top:28px;padding-bottom:64px}
.banner{display:flex;align-items:center;gap:14px;padding:18px 20px;border:1px solid var(--border);border-left:4px solid var(--c);border-radius:10px;background:var(--panel)}
.banner.operational{--c:var(--ok)}.banner.degraded{--c:var(--warn)}.banner.outage{--c:var(--bad)}
.banner .ic{width:28px;height:28px;border-radius:50%;background:var(--c);color:var(--bg);display:grid;place-items:center;font-weight:700;flex:none}
.banner h1{font-size:18px;margin:0;letter-spacing:-.01em}.banner p{margin:2px 0 0;font-size:12.5px;color:var(--muted)}
.stale{margin-top:10px;padding:8px 12px;border:1px solid var(--warn);color:var(--warn);border-radius:8px;font-size:13px}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:14px 0 28px}
.tile{padding:14px 16px;border:1px solid var(--border);border-radius:10px;background:var(--panel)}
.tile .k{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:600}
.tile .v{font-size:22px;font-weight:600;margin-top:4px;letter-spacing:-.02em}
h2{font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:600;margin:28px 0 10px;color:var(--text)}
.card{padding:16px 18px;border:1px solid var(--border);border-radius:10px;background:var(--panel);margin-bottom:10px;transition:border-color .15s}
.card:hover{border-color:#ffffff30}
:root[data-theme=light] .card:hover{border-color:#00000030}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.name{font-weight:600;font-size:15px}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;padding:2px 10px 2px 8px;border-radius:99px;background:var(--tag);color:var(--c)}
.pill::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--c)}
.operational{--c:var(--ok)}.degraded{--c:var(--warn)}.outage{--c:var(--bad)}.unknown{--c:var(--muted)}
.up{font-size:13px;color:var(--muted)}
.bar{display:flex;gap:3px;margin:14px 0 6px}
.day{position:relative;flex:1;height:30px;border-radius:3px;background:var(--none);transition:transform .1s,filter .1s}
.day.operational{background:var(--ok)}.day.degraded{background:var(--warn)}.day.outage{background:var(--bad)}
.day:hover{filter:brightness(1.15);transform:scaleY(1.12)}
.day::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 8px);left:50%;transform:translateX(-50%);white-space:nowrap;padding:5px 9px;border:1px solid var(--border);border-radius:6px;background:var(--panel);color:var(--text);font:12px "JetBrains Mono",ui-monospace,monospace;box-shadow:var(--shadow);opacity:0;pointer-events:none;z-index:5}
.day:hover::after{opacity:1}
.day:nth-child(-n+4)::after{left:0;transform:none}.day:nth-last-child(-n+4)::after{left:auto;right:0;transform:none}
.axis{display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted)}
.meta{display:flex;gap:18px;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--muted)}
.meta b{color:var(--text);font-weight:500}
details.src{border:1px solid var(--border);border-radius:10px;background:var(--panel)}
details.src summary{list-style:none;cursor:pointer;padding:14px 18px;display:flex;justify-content:space-between;align-items:center;gap:12px}
details.src summary::-webkit-details-marker{display:none}
.fails{display:flex;flex-wrap:wrap;gap:6px;padding:0 18px 16px}
.chip{font:12px "JetBrains Mono",ui-monospace,monospace;padding:2px 8px;border-radius:4px;background:var(--tag);color:var(--bad)}
.tl{list-style:none;margin:0;padding:0 0 0 16px;border-left:1px solid var(--border)}
.tl li{position:relative;padding:0 0 18px 16px}
.tl li::before{content:"";position:absolute;left:-21px;top:5px;width:9px;height:9px;border-radius:50%;background:var(--c);border:2px solid var(--bg)}
.tl .t{font-weight:600}.tl .m{font-size:12px;color:var(--muted);margin-top:2px}
.empty{padding:14px 18px;border:1px dashed var(--border);border-radius:10px;color:var(--muted)}
footer{margin-top:32px;font-size:12px;color:var(--muted)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (max-width:640px){.tiles{grid-template-columns:repeat(2,1fr)}.wrap{padding:0 14px}.live span.t{display:none}.bar{gap:2px}.day{height:26px}}`;

const SCRIPT = `(function(){
function rel(ts){var s=Math.max(0,(Date.now()-Date.parse(ts))/1000);if(s<90)return"just now";if(s<5400)return Math.round(s/60)+" min ago";if(s<129600)return Math.round(s/3600)+" h ago";return Math.round(s/86400)+" d ago"}
function tick(){document.querySelectorAll("time[data-ts]").forEach(function(e){e.textContent=rel(e.getAttribute("data-ts"))})}
setInterval(tick,30000);
var left=60,el=document.getElementById("cd");
setInterval(function(){left--;if(el)el.textContent=left+"s";if(left<=0)location.reload()},1000);
})();`;

function dur(a, b) {
  const s = Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 172800) return `${Math.round(s / 360) / 10} h`;
  return `${Math.round(s / 8640) / 10} d`;
}

function uptime(days) {
  const known = days.filter((d) => d !== "unknown");
  if (!known.length) return null;
  const score = known.reduce((n, d) => n + (d === "operational" ? 1 : d === "degraded" ? 0.5 : 0), 0);
  return (score / known.length) * 100;
}
const pct = (v) => (v === null ? "—" : `${(Math.floor(v * 10) / 10).toFixed(1)}%`);

function relTime(ts, now) {
  return ts ? `<time datetime="${esc(ts)}" data-ts="${esc(ts)}">${esc(ago(ts, now))}</time>` : "never";
}

export function renderPage(data, { now = Date.now(), stale = false, refresh = true } = {}) {
  const [level, label] = overall(data);
  const base = data.generated_at ? Date.parse(data.generated_at) : now;
  const dayDate = (back) => new Date(base - back * 86400000).toISOString().slice(0, 10);
  const all = data.components.flatMap((c) => data.days[c.id] || []);
  const total = uptime(all);
  const okCount = data.components.filter((c) => c.state === "operational").length;
  const pipe = data.components.find((c) => c.id === "pipeline") || data.components[0];
  const tiles = [
    ["30-day uptime", pct(total)],
    ["Components up", `${okCount}/${data.components.length}`],
    ["Last pipeline run", pipe ? relTime(pipe.last_run_at, now) : "—"],
    ["Open incidents", String(data.incidents.open.length)],
  ].map(([k, v]) => `<div class="tile"><div class="k">${k}</div><div class="v num">${v}</div></div>`).join("");
  const comps = data.components.map((c) => {
    const days = data.days[c.id] || [];
    const padded = [...Array(Math.max(0, DAYS - days.length)).fill("unknown"), ...days];
    const bar = padded.map((s, i) => `<span class="day ${s}" data-tip="${dayDate(DAYS - 1 - i)} · ${STATE_LABEL[s]}"></span>`).join("");
    return `<section class="card"><div class="row"><span class="name">${esc(c.name)}</span>
<span class="row" style="gap:14px"><span class="up num">${pct(uptime(days))} uptime</span><span class="pill ${c.state}">${STATE_LABEL[c.state]}</span></span></div>
<div class="bar" role="img" aria-label="Daily status, last ${DAYS} days">${bar}</div>
<div class="axis"><span>${DAYS} days ago</span><span>Today</span></div>
<div class="meta"><span>Last run <b class="num">${relTime(c.last_run_at, now)}</b></span><span>Last success <b class="num">${relTime(c.last_success_at, now)}</b></span>${c.detail ? `<span>${esc(c.detail)}</span>` : ""}</div></section>`;
  }).join("\n");
  const s = data.sources;
  const src = s ? `<h2>Job sources</h2><details class="src"${s.failing.length ? " open" : ""}><summary><span class="name">${s.failing.length ? `${s.failing.length} failing` : `All ${s.total} sources OK`}</span>
<span class="pill ${s.ok === s.total ? "operational" : "degraded"} num">${s.ok} / ${s.total} healthy</span></summary>
${s.failing.length ? `<div class="fails">${s.failing.map((f) => `<span class="chip">${esc(f)}</span>`).join("")}</div>` : ""}</details>` : "";
  const li = (i, open) => `<li class="${open ? "outage" : "operational"}"><div class="t">${esc(i.title)}</div>
<div class="m">${esc(i.component)} · started ${relTime(i.started_at, now)} · ${open ? "ongoing" : i.resolved_at && i.started_at ? `resolved after <span class="num">${esc(dur(i.started_at, i.resolved_at))}</span>` : "resolved"}</div></li>`;
  const items = [...data.incidents.open.map((i) => li(i, true)), ...data.incidents.recent.map((i) => li(i, false))];
  const inc = items.length ? `<ul class="tl">${items.join("")}</ul>` : `<div class="empty">No incidents in the last 30 days.</div>`;
  const icon = level === "operational" ? "✓" : "!";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>INTRN Status</title><meta name="robots" content="noindex"><style>${CSS}</style></head><body>
<header><div class="wrap"><span class="brand"><svg width="28" height="28" viewBox="0 0 40 40" fill="none" aria-hidden="true"><path d="M3 30h8l5-10 5 6 6-14 5 8h5" stroke="var(--accent)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M27 12l-3-3h6z" fill="var(--accent)"/></svg><span class="word">INTRN</span></span><span class="sub">Status</span><span class="sp"></span>
<span class="live"><span class="dot"></span><span class="t">Auto-refresh</span><span class="num" id="cd">60s</span></span></div></header>
<main class="wrap">
<div class="banner ${level}"><span class="ic" aria-hidden="true">${icon}</span><div><h1>${label}</h1><p>Updated ${relTime(data.generated_at, now)}</p></div></div>
${stale ? `<div class="stale">Showing cached data; the status feed is unreachable.</div>` : ""}
<div class="tiles">${tiles}</div>
<h2>Components</h2>
${comps}
${src}
<h2>Incidents</h2>${inc}
<footer>Times are relative to your clock. Data refreshes every minute.</footer>
</main><script>${refresh ? SCRIPT : SCRIPT.replace("location.reload()", "left=60")}</script></body></html>`;
}

const SECURITY = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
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
