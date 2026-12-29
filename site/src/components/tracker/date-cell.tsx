"use client";

import { useEffect, useId, useRef, useState } from "react";

type DateCellProps = {
  label: string;
  /** The stored day as `YYYY-MM-DD`, or "" for none. */
  value: string;
  max: string;
  busy: boolean;
  /** Resolves to "" when saved, or to the reason to show beside the field. A rejected save passes null. */
  onSave: (next: string | null) => Promise<string | null>;
};

export function DateCell({ label, value, max, busy, onSave }: DateCellProps) {
  const input = useRef<HTMLInputElement>(null);
  // A native date input fires change for each typed digit, so typed dates wait for blur or Enter.
  const typing = useRef(false);
  const saving = useRef(false);
  const [error, setError] = useState("");
  const errorId = useId();

  // The server renders in its own time zone and hydration keeps its attributes, so set both here.
  useEffect(() => {
    if (!input.current) return;
    input.current.value = value;
    input.current.max = max;
  }, [value, max]);

  async function save(next: string | null) {
    if (busy || saving.current) return;
    saving.current = true;
    setError("");
    const failure = await onSave(next);
    saving.current = false;
    if (failure === "") return;
    if (input.current) input.current.value = value;
    setError(failure ?? "");
  }

  function commit() {
    const field = input.current;
    if (!field || busy || saving.current) return;
    typing.current = false;
    // A half-typed date reads as empty, which must not clear the stored one.
    if (field.validity.badInput) {
      field.value = "";
      field.value = value;
      setError("Enter a complete date.");
    } else if (field.value !== value) {
      void save(field.value || null);
    }
  }

  return <div className="tr-date-edit">
    <input ref={input} type="date" className={`input tr-date-input${value ? "" : " is-empty"}`} aria-label={label}
      aria-describedby={error ? errorId : undefined} aria-invalid={error ? true : undefined}
      defaultValue={value} min="2000-01-01" max={max} readOnly={busy}
      onPointerDown={() => { typing.current = false; }}
      onKeyDown={(event) => { if (event.key === "Enter") commit(); else typing.current = true; }}
      onChange={() => { if (!typing.current) commit(); }}
      onBlur={commit} />
    {value && <button type="button" className="link-btn tr-date-clear" aria-label={`Clear ${label.toLowerCase()}`} aria-disabled={busy}
      // Keeps a half-finished date from saving on blur just before it is cleared. Other fields still blur and save.
      onMouseDown={(event) => { if (document.activeElement === input.current) event.preventDefault(); }}
      onClick={() => { if (!busy) { input.current?.focus(); void save(null); } }}>Clear</button>}
    {error && <p className="error-text tr-date-error" id={errorId} role="alert">{error}</p>}
  </div>;
}
