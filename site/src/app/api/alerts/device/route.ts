import { replaceDevice } from "@/lib/alert-device";
import type { AlertDb } from "@/lib/push";
import { createViewerClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const { db, user, error } = await createViewerClient();
  return replaceDevice(request, {
    userId: async () => {
      if (error && error.name !== "AuthSessionMissingError") throw error;
      return user?.id ?? null;
    },
    db: db as unknown as AlertDb,
  });
}
