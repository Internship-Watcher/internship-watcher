"use client";

import { useEffect } from "react";
import { browserPush, pushSupported, syncDevice, type AlertDb } from "@/lib/push";
import { createClient } from "@/lib/supabase/client";

/** Keeps this browser's saved phone alerts current. Does nothing unless alerts were added here. */
export function PushSync({ userId }: { userId: string }) {
  useEffect(() => {
    if (!pushSupported()) return;
    // The account this page was rendered for; the database refuses it if another is signed in by now.
    syncDevice(createClient() as unknown as AlertDb, browserPush(), userId)
      .catch(error => console.error("Failed to update phone alerts", error));
  }, [userId]);
  return null;
}
