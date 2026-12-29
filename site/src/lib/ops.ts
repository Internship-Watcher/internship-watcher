// Pure helpers for the /status and /analytics pages.
import { STALE_MS } from "./stale-notice.ts";

export const RANGES = ["24h", "7d", "30d", "90d"] as const;
export type Range = (typeof RANGES)[number];

export function parseRange(value: string | undefined | null): Range {
  return (RANGES as readonly string[]).includes(value ?? "") ? (value as Range) : "7d";
}

const RANGE_MS: Record<Range, number> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, "90d": 90 * 86_400_000 };

export function rangeWindow(range: Range, now = new Date()) {
  const to = now.getTime();
  return { range, from: new Date(to - RANGE_MS[range]).toISOString(), to: new Date(to).toISOString(), bucket: range === "24h" ? "hour" as const : "day" as const };
}

export type Delta = { text: string; tone: "good" | "bad" | "flat" };

export function delta(current: number, previous: number, unit: "percent" | "points" = "percent", lowerIsBetter = false): Delta {
  if (unit === "points") {
    const pp = (current - previous) * 100;
    if (Math.abs(pp) < 0.05) return { text: "–", tone: "flat" };
    const up = pp > 0;
    return { text: `${up ? "↑" : "↓"} ${Math.abs(pp).toFixed(1)} pp`, tone: up === lowerIsBetter ? "bad" : "good" };
  }
  if (current === previous) return { text: "–", tone: "flat" };
  if (previous === 0) return { text: "new", tone: lowerIsBetter ? "bad" : "good" };
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.05) return { text: "–", tone: "flat" };
  const up = pct > 0;
  return { text: `${up ? "↑" : "↓"} ${Math.abs(pct).toFixed(1)}%`, tone: up === lowerIsBetter ? "bad" : "good" };
}

const missing = (n: number | null | undefined): n is null | undefined => n == null || !Number.isFinite(n);

export function formatCount(n: number | null | undefined) { return missing(n) ? "–" : Math.round(n).toLocaleString("en-US"); }
export function formatPercent(n: number | null | undefined) { return missing(n) ? "–" : `${(n * 100).toFixed(1)}%`; }
export function formatDuration(seconds: number | null | undefined) {
  if (missing(seconds)) return "–";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function rankWidths<K extends string>(rows: ({ key: string } & { [P in K]?: number })[], field: K) {
  const max = Math.max(0, ...rows.map((r) => Number(r[field]) || 0));
  return rows.map((r) => `${max ? (((Number(r[field]) || 0) / max) * 100).toFixed(1) : "0.0"}%`);
}

export function heatmapGrid(rows: { dow: number; hour: number; visitors: number }[]) {
  const cells = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const r of rows) if (r.dow >= 0 && r.dow < 7 && r.hour >= 0 && r.hour < 24) cells[r.dow][r.hour] += r.visitors;
  return { cells, max: Math.max(0, ...cells.flat()) };
}

export type ComponentState = "operational" | "degraded" | "outage" | "unknown";
export type StatusComponent = { id: string; name: string; state: ComponentState; lastRunAt: string | null; lastSuccessAt: string | null; stale: boolean; detail: string };
export type StatusSnapshot = { generatedAt: string | null; lastCheckAt: string | null; components: StatusComponent[] };

const STATES: ComponentState[] = ["operational", "degraded", "outage", "unknown"];
const isoOrNull = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);

export function parseStatus(raw: unknown): StatusSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.components)) return null;
  const components: StatusComponent[] = [];
  for (const c of r.components) {
    if (!c || typeof c !== "object") return null;
    const o = c as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.name !== "string") return null;
    components.push({
      id: o.id, name: o.name,
      state: STATES.includes(o.state as ComponentState) ? (o.state as ComponentState) : "unknown",
      lastRunAt: isoOrNull(o.last_run_at), lastSuccessAt: isoOrNull(o.last_success_at),
      stale: o.stale === true, detail: typeof o.detail === "string" ? o.detail : "",
    });
  }
  return { generatedAt: isoOrNull(r.generated_at), lastCheckAt: isoOrNull(r.last_check_at), components };
}

/** A snapshot whose last check is old or missing says nothing about the system now. */
export function expireStatus(snapshot: StatusSnapshot, now: number): StatusSnapshot {
  if (snapshot.lastCheckAt && now - Date.parse(snapshot.lastCheckAt) < STALE_MS) return snapshot;
  return { ...snapshot, components: snapshot.components.map(c => ({ ...c, state: "unknown", detail: "Monitoring data unavailable or stale" })) };
}

export function overallStatus(components: { state: ComponentState }[]): ComponentState {
  if (!components.length) return "unknown";
  for (const s of ["outage", "degraded", "unknown"] as const) if (components.some((c) => c.state === s)) return s;
  return "operational";
}

/** Axis top for a bar chart: the next 1/2.5/5/10 step above the value (minimum 4 so empty charts still draw a grid). */
export function niceMax(value: number) {
  if (!(value > 4)) return 4;
  const mag = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * mag) return step * mag;
  return 10 * mag;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function formatBucket(t: string, bucket: "hour" | "day") {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  return bucket === "hour" ? `${String(d.getUTCHours()).padStart(2, "0")}:00` : `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, "0")}`;
}

const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 } as const;

/** Every UTC bucket overlapping [from, to), with quiet ones zero-filled so bars keep their time position. */
export function fillBuckets<T extends { t: string }>(rows: T[], from: string, to: string, bucket: "hour" | "day", empty: Omit<T, "t">): T[] {
  const step = BUCKET_MS[bucket], start = Date.parse(from), end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return rows;
  const byTime = new Map<number, T>();
  for (const r of rows) { const t = Date.parse(r.t); if (Number.isFinite(t)) byTime.set(t, r); }
  for (let t = Math.floor(start / step) * step; t < end; t += step) {
    if (!byTime.has(t)) byTime.set(t, { ...empty, t: new Date(t).toISOString() } as T);
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
}

/** A per-visit rate or average only exists for a window that had visits. */
export function sessionValue(value: number, visits: number) { return visits > 0 ? value : null; }

/** Compare per-visit metrics only when both windows had visits; otherwise there is no baseline. */
export function sessionDelta(current: number, previous: number, currentVisits: number, previousVisits: number,
  unit: "percent" | "points" = "percent", lowerIsBetter = false): Delta | undefined {
  return currentVisits > 0 && previousVisits > 0 ? delta(current, previous, unit, lowerIsBetter) : undefined;
}
