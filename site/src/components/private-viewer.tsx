"use client";

import { useEffect, useState, type ReactNode } from "react";
import { isLocalSignOut } from "@/lib/sign-out";
import { loadClient } from "@/lib/supabase/lazy-client";

export function PrivateViewer({ userId, children }: { userId: string; children: ReactNode }) {
  const [change, setChange] = useState<"reload" | "sign-out" | null>(null);

  useEffect(() => {
    if (change === "reload") window.location.reload();
  }, [change]);

  useEffect(() => {
    let active = true;
    let invalidated = false;
    let stop: (() => void) | undefined;
    function compare(id: string | undefined) {
      if (!active || invalidated || id === userId) return;
      invalidated = true;
      setChange(id === undefined && isLocalSignOut(userId) ? "sign-out" : "reload");
    }
    async function check() {
      if (invalidated) return;
      try {
        const { auth } = await loadClient();
        const { data: { session }, error } = await auth.getSession();
        if (!error) compare(session?.user.id);
      } catch {
        // A check that couldn't finish tells us nothing about the account.
      }
    }
    function onVisibility() {
      if (document.visibilityState === "visible") void check();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) void check();
    }
    void loadClient().then(({ auth }) => {
      if (!active) return;
      const { data: { subscription } } = auth.onAuthStateChange((event, session) => {
        // The server verified the initial viewer. Rechecking the SDK's initial snapshot can loop.
        if (event !== "INITIAL_SESSION") compare(session?.user.id);
      });
      stop = () => subscription.unsubscribe();
    }).catch(error => console.error("Failed to follow the signed-in account", error));

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      active = false;
      stop?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [userId]);

  return change ? null : children;
}
