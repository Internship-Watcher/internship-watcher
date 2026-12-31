import type { DB } from "../feed";

export async function requireCurrentViewer(db: DB, userId: string) {
  const { data: { user }, error } = await db.auth.getUser();
  if (user?.id !== userId) throw new Error("The signed-in account changed.");
  if (error) throw error;
}
