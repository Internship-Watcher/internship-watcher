type VisibilityDocument = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
type IntervalWindow = { setInterval(handler: () => void, ms: number): number; clearInterval(id: number): void };

/** Refresh on an interval and when the tab becomes visible, never while hidden. Returns a cleanup function. */
export function watchVisibleRefresh(doc: VisibilityDocument, win: IntervalWindow, refresh: () => void, intervalMs = 60_000) {
  const tick = () => { if (doc.visibilityState === "visible") refresh(); };
  const timer = win.setInterval(tick, intervalMs);
  doc.addEventListener("visibilitychange", tick);
  return () => {
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", tick);
  };
}
