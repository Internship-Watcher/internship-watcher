"use client";

import { useEffect } from "react";
import { browserPush, pushSupported, syncDevice, type AlertDb } from "@/lib/push";
import { loadClient } from "@/lib/supabase/lazy-client";

/** Keeps this browser's saved phone alerts current. Does nothing unless alerts were added here. */
export function PushSync({ userId }: { userId: string }) {
  useEffect(() => {
    if (!pushSupported()) return;
    // Downloads the client only if this browser has saved alerts to check.
    const db: AlertDb = { rpc: async (name, args) => (await loadClient() as unknown as AlertDb).rpc(name, args) };
    // The account this page was rendered for; the database refuses it if another is signed in by now.
    syncDevice(db, browserPush(), userId)
      .catch(error => console.error("Failed to update phone alerts", error));
  }, [userId]);
  return null;
}
