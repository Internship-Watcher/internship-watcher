import type { SupabaseClient } from "@supabase/supabase-js";

export type Ranked = { key: string; visitors: number };
export type Totals = { visitors: number; visits: number; views: number; bounce_rate: number; avg_duration_s: number };
export type AnalyticsSummary = Totals & {
  prev: Totals;
  series: { t: string; views: number; visitors: number }[];
  pages: Ranked[]; entry_pages: Ranked[]; exit_pages: Ranked[]; referrers: Ranked[];
  countries: Ranked[]; devices: Ranked[]; browsers: Ranked[]; os: Ranked[];
  heatmap: { dow: number; hour: number; visitors: number }[];
};
export type ProductMetrics = {
  open_jobs_by_source: { key: string; n: number }[] | null;
  new_jobs_per_day: { t: string; n: number }[] | null;
  signups: { total: number; last_7d: number } | null;
  tracker: { saved: number; applied: number } | null;
  active_watches: number | null;
};

type Rpc = { rpc(name: string, args?: object): PromiseLike<{ data: unknown; error: { message: string } | null }> };

// The RPCs come from the 20261215 analytics migration; they are called untyped until database.types is regenerated.
async function call<T>(db: SupabaseClient, name: string, args?: object): Promise<T> {
  const { data, error } = await (db as unknown as Rpc).rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export const analyticsSummary = (db: SupabaseClient, from: string, to: string, bucket: "hour" | "day") =>
  call<AnalyticsSummary>(db, "analytics_summary", { p_from: from, p_to: to, p_bucket: bucket });
export const productMetrics = (db: SupabaseClient) => call<ProductMetrics>(db, "product_metrics");
