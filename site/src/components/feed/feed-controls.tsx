"use client";

import type { FeedFilters } from "@/lib/feed";
import { DegreeTabs } from "./degree-tabs";
import { FilterBar } from "./filter-bar";

export function FeedControls({ filters, bs, newGrad, indexed, signedIn, openSearch, pending, change }: {
  pending: boolean;
  change: (patch: Partial<FeedFilters>) => void;
  filters: FeedFilters;
  bs: number | null;
  newGrad: number | null;
  indexed: boolean;
  signedIn: boolean;
  openSearch: boolean;
}) {
  return (
    <div className="feed-controls" aria-busy={pending}>
      <div className="feed-controls-status" role="status" aria-live="polite" aria-atomic="true">
        {pending && <><span className="feed-controls-spinner" aria-hidden="true" /><span>Updating results</span></>}
      </div>
      <DegreeTabs filters={filters} bs={bs} newGrad={newGrad} />
      {(filters.level !== "new" || newGrad !== null) && <FilterBar indexed={indexed} signedIn={signedIn} filters={filters} openSearch={openSearch} onChange={change} pending={pending} />}
    </div>
  );
}
