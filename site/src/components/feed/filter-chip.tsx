"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronIcon } from "@/components/shell/icons";

/** A chip button that opens a small popover. Closes on outside click and Escape. */
export function FilterChip({ label, value, active, children }: { label: string; value: string; active: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!open || !element) return;
    function align() {
      if (!element) return;
      element.style.left = "";
      const bounds = element.getBoundingClientRect();
      const overflow = bounds.right + window.scrollX + 16 - document.documentElement.clientWidth;
      if (overflow > 0) element.style.left = `-${overflow}px`;
    }
    align();
    const observer = new ResizeObserver(align);
    if (wrap.current) observer.observe(wrap.current);
    window.addEventListener("resize", align);
    return () => { observer.disconnect(); window.removeEventListener("resize", align); };
  }, [open, value]);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const close = () => { setOpen(false); button.current?.focus(); };
  return <div className="chip-wrap" ref={wrap} onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }} onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); close(); } }}>
    <button ref={button} type="button" className={`chip${active ? " active" : ""}`} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => setOpen(!open)}>
      {label} <span className="value">{value}</span><ChevronIcon />
    </button>
    {open && <div ref={panel} className="popover" id={panelId} role="dialog" aria-label={`${label} filter`}>{children(close)}</div>}
  </div>;
}
