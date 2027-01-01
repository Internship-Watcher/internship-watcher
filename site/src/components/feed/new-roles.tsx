"use client";

import { useEffect, useState } from "react";
import type { FeedFilters } from "@/lib/feed";
import { countNewRoles, newRolesDue, newRolesUrl, type NewRoles as Found } from "@/lib/new-roles";
import { watchQuery } from "@/lib/watch-store";
import { useWatch } from "./search-watch";

const TIMEOUT = 15_000;

/** Offers new roles when someone comes back to an older page. Mount it with a new key for each loaded page. */
export function NewRoles({ account, filters, builtAt, show }: {
  account: string | null; filters: FeedFilters; builtAt: number | null; show: () => void;
}) {
  const [found, setFound] = useState<Found | null>(null);
  // A watch on this search shows its own banner.
  const watched = useWatch(account)?.query === watchQuery(filters);
  const url = watched ? null : newRolesUrl(filters, builtAt, account);

  useEffect(() => {
    if (!url) return;
    const cleanup = new AbortController();
    let last = Date.now(), busy = false;
    async function check() {
      if (!url || busy || document.hidden || !newRolesDue(last, Date.now())) return;
      busy = true;
      last = Date.now();
      try {
        const response = await fetch(url, { cache: "no-store", credentials: "same-origin",
          signal: AbortSignal.any([cleanup.signal, AbortSignal.timeout(TIMEOUT)]) });
        if (response.status === 200) setFound(countNewRoles(await response.json()));
      } catch { /* Nothing to show: refreshing still works, and the next visit checks again. */ }
      finally { busy = false; }
    }
    const back = () => void check();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      cleanup.abort();
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [url]);

  if (!found || watched) return null;
  return <div className="new-roles" role="status">
    <button type="button" className="btn btn-primary" onClick={show}>
      Show {found.count.toLocaleString("en-US")}{found.more ? "+" : ""} new {found.count === 1 && !found.more ? "role" : "roles"}</button>
  </div>;
}
