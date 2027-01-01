import type { DB } from "./feed";
import { requireCurrentViewer } from "./supabase/require-current-viewer.ts";

export async function loadDismissals(db: DB, userId: string) {
  const dismissed = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.from("recommendation_dismissals").select("identity")
      .eq("user_id", userId).order("identity").range(offset, offset + 999);
    // Keep the existing shortlist usable until the migration is installed.
    if (error?.code === "PGRST205" || error?.code === "42P01") return null;
    if (error) throw error;
    for (const row of data) dismissed.add(row.identity);
    if (data.length < 1000) return dismissed;
  }
}

async function deleteDismissals(db: DB, userId: string, identity?: string) {
  let query = db.from("recommendation_dismissals").delete().eq("user_id", userId);
  if (identity !== undefined) query = query.eq("identity", identity);
  const { data, error } = await query.select("identity");
  if (error) throw error;
  if (!data?.length) await requireCurrentViewer(db, userId);
}

export async function clearDismissals(db: DB, userId: string) {
  await deleteDismissals(db, userId);
}

export async function setDismissed(db: DB, userId: string, identity: string, hide: boolean) {
  if (!hide) return deleteDismissals(db, userId, identity);
  const { error } = await db.from("recommendation_dismissals").upsert({ user_id: userId, identity }, { ignoreDuplicates: true });
  if (error) throw error;
}
