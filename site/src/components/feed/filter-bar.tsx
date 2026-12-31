"use client";

import { useEffect, useState } from "react";
import { CATEGORIES, type Category } from "@/lib/classify";
import { DEFAULT_FILTERS, hasActiveFilters, POSTED_OPTIONS, TERM_OPTIONS, type FeedFilters } from "@/lib/feed";
import { SearchIcon } from "@/components/shell/icons";
import { FilterChip } from "./filter-chip";

function categoryValue(cats: Category[]) {
  if (!cats.length) return "Any";
  return cats.length > 2 ? `${cats.slice(0, 2).join(", ")} +${cats.length - 2}` : cats.join(", ");
}

export function FilterBar({ indexed, filters, openSearch, signedIn, onChange: go, pending }: { indexed: boolean; signedIn: boolean; filters: FeedFilters; openSearch: boolean; onChange: (patch: Partial<FeedFilters>) => void; pending: boolean }) {
  const [q, setQ] = useState(filters.q);
  const [loc, setLoc] = useState(filters.loc);
  // Keep an in-progress draft while unrelated filters change. Update it when the committed
  // query/location changes through submit, back/forward navigation, or another page control.
  useEffect(() => setQ(filters.q), [filters.q]);
  useEffect(() => setLoc(filters.loc), [filters.loc]);

  useEffect(() => {
    if (openSearch || filters.q) document.body.setAttribute("data-search-open", "");
    if (openSearch) document.getElementById("feed-search")?.focus();
    return () => { document.body.removeAttribute("data-search-open"); };
  }, [openSearch, filters.q]);

  function toggleCategory(category: Category) {
    const cats = filters.cats.includes(category) ? filters.cats.filter((c) => c !== category) : [...filters.cats, category];
    go({ cats });
  }

  const locationValue = filters.remote ? (filters.loc ? `${filters.loc} · Remote` : "Remote") : filters.loc || "Any";
  return <div className="filter-bar" aria-busy={pending}>
    <form role="search" className="search-field" onSubmit={(event) => { event.preventDefault(); go({ q: q.trim() }); }}>
      <SearchIcon size={15} />
      <label htmlFor="feed-search" className="sr-only">Search roles</label>
      <input id="feed-search" type="search" value={q} onChange={(event) => setQ(event.target.value)} placeholder="Search roles, companies or locations" maxLength={120} autoComplete="off" enterKeyHint="search" />
      {q.trim() !== filters.q && <button type="submit" className="link-btn">{q.trim() ? "Search" : "Clear"}</button>}
    </form>
    <div className="chip-row">
      {hasActiveFilters(filters) && <button type="button" className="chip reset-filters" onClick={() => {
        setQ(""); setLoc(""); go({ ...DEFAULT_FILTERS, forYou: filters.forYou, level: filters.level });
      }}>Clear filters ×</button>}
      <button type="button" className="chip" aria-pressed={filters.top} onClick={() => go({ top: !filters.top })}>★ {signedIn ? "Your companies" : "Top companies"}</button>
      <FilterChip label="Category" value={categoryValue(filters.cats)} active={filters.cats.length > 0}>
        {() => <>
          <div className="popover-title">Role category</div>
          {CATEGORIES.map((category) => <label className="option" key={category}>
            <input type="checkbox" checked={filters.cats.includes(category)} onChange={() => toggleCategory(category)} />{category}
          </label>)}
          {filters.cats.length > 0 && <div className="popover-actions"><button type="button" className="link-btn" onClick={() => go({ cats: [] })}>Clear</button></div>}
        </>}
      </FilterChip>
      {(indexed || filters.pay || filters.sponsor) && <>
        <button type="button" className="chip" aria-pressed={filters.pay} onClick={() => go({ pay: !filters.pay })}>Pay listed</button>
        <FilterChip label="Sponsorship" value={filters.sponsor === "welcome" ? "Possible" : filters.sponsor ? "Mentioned" : "Any"} active={Boolean(filters.sponsor)}>
          {close => <>
            {([["", "Any"], ["welcome", "Sponsorship possible"], ["mentioned", "Any mention, including refusals"]] as const).map(([sponsor, label]) =>
              <button type="button" className="option option-btn" key={sponsor} aria-pressed={filters.sponsor === sponsor} onClick={() => { go({ sponsor }); close(); }}>{label}</button>)}
          </>}
        </FilterChip>
      </>}
      <FilterChip label="Posted" value={filters.posted} active={filters.posted !== "45d"}>
        {(close) => <div role="group" aria-label="Posted within">
          <div className="popover-title" aria-hidden="true">Posted within</div>
          {POSTED_OPTIONS.map((posted) => <button type="button" className="option option-btn mono" key={posted} aria-pressed={filters.posted === posted} onClick={() => { go({ posted }); close(); }}>{posted}</button>)}
        </div>}
      </FilterChip>
      {filters.level !== "new" && <FilterChip label="Term" value={filters.term || "Any"} active={Boolean(filters.term)}>
        {(close) => <div role="group" aria-label="Term">
          <div className="popover-title" aria-hidden="true">Term</div>
          {[...TERM_OPTIONS, ""].map((term) => <button type="button" className="option option-btn" key={term || "any"} aria-pressed={filters.term === term} onClick={() => { go(term ? { term } : { term, listedTerm: false }); close(); }}>{term || "Any"}</button>)}
          {filters.term && <label className="option"><input type="checkbox" checked={!filters.listedTerm} onChange={() => go({ listedTerm: !filters.listedTerm })} />Include roles with no listed term</label>}
        </div>}
      </FilterChip>}
      <FilterChip label="Location" value={locationValue} active={Boolean(filters.loc || filters.remote)}>
        {(close) => <form onSubmit={(event) => { event.preventDefault(); go({ loc: loc.trim() }); close(); }} className="location-form">
          <label className="popover-title" htmlFor="loc-input" style={{ padding: 0 }}>City, state or country</label>
          <input id="loc-input" className="input" value={loc} onChange={(event) => setLoc(event.target.value)} placeholder="Austin, TX" maxLength={80} autoFocus />
          <label className="option" style={{ padding: "4px 0" }}><input type="checkbox" checked={filters.remote} onChange={() => go({ remote: !filters.remote })} />Remote</label>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <button type="button" className="link-btn" onClick={() => { setLoc(""); go({ loc: "", remote: false }); close(); }}>Clear</button>
            <button type="submit" className="btn btn-primary">Apply</button>
          </div>
        </form>}
      </FilterChip>
      {filters.company && <button type="button" className="chip active" onClick={() => go({ company: "" })} aria-label={`Clear company filter ${filters.company}`}>Company <span className="value">{filters.company}</span> ×</button>}
    </div>
  </div>;
}
