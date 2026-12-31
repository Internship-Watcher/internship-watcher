import { replaceDevice } from "@/lib/alert-device";
import type { AlertDb } from "@/lib/push";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const db = await createClient();
  return replaceDevice(request, {
    signedIn: async () => Boolean((await db.auth.getUser()).data.user),
    db: db as unknown as AlertDb,
  });
}
