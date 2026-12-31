import type { DB } from "./feed";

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

export async function clearDismissals(db: DB, userId: string) {
  const { error } = await db.from("recommendation_dismissals").delete().eq("user_id", userId);
  if (error) throw error;
}

export async function setDismissed(db: DB, userId: string, identity: string, hide: boolean) {
  const table = db.from("recommendation_dismissals");
  const { error } = hide
    ? await table.upsert({ user_id: userId, identity }, { ignoreDuplicates: true })
    : await table.delete().eq("user_id", userId).eq("identity", identity);
  if (error) throw error;
}
