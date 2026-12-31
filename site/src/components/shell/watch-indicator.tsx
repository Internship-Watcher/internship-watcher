"use client";

import Link from "@/components/app-link";
import { stopWatch, useWatch } from "@/components/feed/search-watch";

/** Link back to the watched search plus a one-click stop, on every page of this account. */
export function WatchIndicator({ account }: { account: string | null }) {
  const watch = useWatch(account);
  if (!watch) return null;
  const count = watch.unread.length;
  return <span className="watch-indicator">
    <Link href={watch.query} className="watch-link" title="Open your watched search">
      <span className="watch-dot" aria-hidden="true" />Watching{count > 0 && <span className="watch-count">{count > 99 ? "99+" : count} new</span>}
    </Link>
    <button type="button" className="watch-stop" aria-label="Stop watching search" title="Stop watching" onClick={() => stopWatch(account)}>×</button>
  </span>;
}
