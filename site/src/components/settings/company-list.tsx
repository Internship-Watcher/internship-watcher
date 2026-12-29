"use client";

import { useId, useState } from "react";
import { CompanyMark } from "@/components/feed/company-mark";
import { suggestCompanies } from "@/lib/companies";

type CompanyListProps = {
  companies: string[];
  /** Every company with an open role, for suggestions. */
  known: string[];
  busy: boolean;
  onRemove: (company: string) => Promise<boolean>;
  onAdd: (company: string) => Promise<boolean>;
};

export function CompanyList({
  companies,
  known,
  busy,
  onRemove,
  onAdd,
}: CompanyListProps) {
  const [search, setSearch] = useState("");
  const [addInput, setAddInput] = useState("");
  const [addError, setAddError] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listboxId = useId();

  const query = search.trim().toLowerCase();
  const filtered = query
    ? companies.filter((name) => name.toLowerCase().includes(query))
    : companies;

  const suggestions = suggestCompanies(known, companies, addInput);
  const showDropdown = dropdownOpen && suggestions.length > 0;

  async function submitCompany(rawName: string) {
    const trimmed = rawName.trim();
    setAddError("");
    if (!trimmed) return;
    if (trimmed.length > 200) {
      setAddError("Company names must be 200 characters or fewer.");
      return;
    }
    const ok = await onAdd(trimmed);
    if (ok) {
      setAddInput("");
      setActiveIndex(-1);
      setDropdownOpen(false);
    }
  }

  function handleAddKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" && showDropdown) {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % suggestions.length);
      return;
    }
    if (e.key === "ArrowUp" && showDropdown) {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
      return;
    }
    if (e.key === "Escape") {
      setDropdownOpen(false);
      setActiveIndex(-1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (showDropdown && activeIndex >= 0 && suggestions[activeIndex]) {
        void submitCompany(suggestions[activeIndex]);
      } else {
        void submitCompany(addInput);
      }
    }
  }

  const countLabel = query
    ? `${filtered.length} of ${companies.length}`
    : `${companies.length}`;

  return (
    <div className="st-subsection">
      <div className="st-list-head">
        <span className="group-label">Your list</span>
        <span className="st-count">{countLabel}</span>
      </div>

      <input
        type="search"
        className="input"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Filter your companies"
        aria-label="Filter your companies"
      />

      <div className="st-list-scroll" role="region" aria-label="Your companies list">
        {filtered.length === 0 ? (
          <div className="st-list-empty">
            {companies.length === 0
              ? "No companies yet. Add one below, or star one in the feed."
              : "No matching companies."}
          </div>
        ) : (
          filtered.map((name) => (
            <div className="st-company-row" key={name}>
              <CompanyMark company={name} />
              <span className="st-company-name">{name}</span>
              <button
                type="button"
                className="btn"
                disabled={busy}
                aria-label={`Remove ${name}`}
                onClick={() => void onRemove(name)}
              >
                Remove
              </button>
            </div>
          ))
        )}
      </div>

      <form
        className="st-add-row"
        onSubmit={(e) => {
          e.preventDefault();
          void submitCompany(addInput);
        }}
      >
        <div className="st-add-input-wrap">
          <input
            type="text"
            className="input"
            value={addInput}
            placeholder="Add a company"
            aria-label="Add a company"
            autoComplete="off"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showDropdown}
            aria-controls={listboxId}
            onFocus={() => {
              setDropdownOpen(true);
            }}
            onBlur={() => {
              setDropdownOpen(false);
              setActiveIndex(-1);
            }}
            onChange={(e) => {
              setAddInput(e.target.value);
              setAddError("");
              setActiveIndex(-1);
              setDropdownOpen(true);
            }}
            onKeyDown={handleAddKeyDown}
          />
          {showDropdown && (
            <div id={listboxId} className="st-suggestions" role="listbox" aria-label="Companies seen in jobs">
              {suggestions.map((name, idx) => (
                <button
                  key={name}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  data-active={idx === activeIndex ? "true" : undefined}
                  className="st-suggestion"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void submitCompany(name)}
                >
                  <span>{name}</span>
                  <span className="mono muted">+</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="submit" className="btn btn-primary" disabled={busy || !addInput.trim()}>
          Add
        </button>
      </form>
      {addError && (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          {addError}
        </p>
      )}
    </div>
  );
}
