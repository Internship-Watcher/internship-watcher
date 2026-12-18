import { formatBucket, formatCount, heatmapGrid, niceMax, rankWidths } from "@/lib/ops";

type Series = { name: string; className: "primary" | "secondary"; values: number[] };

export function BarChart({ id, labels, series, label, height = 250 }: { id: string; labels: string[]; series: Series[]; label: string; height?: number }) {
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.values)));
  const base = height - 36, top = 18, plot = base - top, left = 55, right = 1065;
  const slot = (right - left) / Math.max(labels.length, 1);
  const group = slot * 0.7, barW = group / series.length - (series.length > 1 ? 2 : 0);
  const every = Math.ceil(labels.length / 12);
  return <svg id={id} className="ops-chart" viewBox={`0 0 1080 ${height}`} role="img" aria-label={label}>
    {[0, 1, 2, 3, 4].map((i) => { const y = base - (i * plot) / 4; return <g key={i}><line className="line" x1={left} x2={right} y1={y} y2={y} /><text x={left - 11} y={y + 4} textAnchor="end">{formatCount((max * i) / 4)}</text></g>; })}
    {labels.map((l, i) => { const x = left + i * slot + (slot - group) / 2; return <g key={i}>
      {i % every === 0 ? <text x={left + i * slot + slot / 2} y={height - 10} textAnchor="middle">{l}</text> : null}
      {series.map((s, j) => { const h = ((s.values[i] ?? 0) / max) * plot; return <rect key={j} className={s.className} x={x + j * (barW + 2)} y={base - h} width={Math.max(barW, 1)} height={h} rx={3}><title>{l}: {formatCount(s.values[i] ?? 0)} {s.name}</title></rect>; })}
    </g>; })}
  </svg>;
}

export function bucketLabels(rows: { t: string }[], bucket: "hour" | "day") { return rows.map((r) => formatBucket(r.t, bucket)); }

export function RankList({ rows, field }: { rows: ({ key: string } & Record<string, unknown>)[]; field: string }) {
  if (!rows.length) return <p className="ops-empty">No data yet.</p>;
  const widths = rankWidths(rows as ({ key: string } & { [k: string]: number })[], field);
  return <ol className="ops-rank">{rows.map((r, i) => <li key={r.key}>
    <div className="ops-rank-line"><span>{r.key || "Direct / none"}</span><span>{formatCount(Number(r[field]))}</span></div>
    <div className="ops-track"><i style={{ "--width": widths[i] } as React.CSSProperties} /></div>
  </li>)}</ol>;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function Heatmap({ rows }: { rows: { dow: number; hour: number; visitors: number }[] }) {
  const { cells, max } = heatmapGrid(rows);
  return <div className="ops-heat" role="img" aria-label="Visitor-days by weekday and hour, UTC">
    <span />{Array.from({ length: 24 }, (_, h) => <b key={h}>{h % 6 === 0 ? h : ""}</b>)}
    {cells.map((row, d) => [<b key={`d${d}`} style={{ textAlign: "left" }}>{DAYS[d]}</b>, ...row.map((v, h) =>
      <i key={`${d}-${h}`} title={`${DAYS[d]} ${String(h).padStart(2, "0")}:00 UTC: ${formatCount(v)} visitor-days`} style={{ "--level": max ? v / max : 0 } as React.CSSProperties} />)])}
  </div>;
}
