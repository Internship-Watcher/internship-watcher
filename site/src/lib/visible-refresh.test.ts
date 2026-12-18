import assert from "node:assert/strict";
import test from "node:test";
import { watchVisibleRefresh } from "./visible-refresh.ts";

function fakes() {
  const listeners = new Set<() => void>();
  const timers = new Map<number, { handler: () => void; ms: number }>();
  const doc = { visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (type: string, fn: () => void) => { assert.equal(type, "visibilitychange"); listeners.add(fn); },
    removeEventListener: (type: string, fn: () => void) => { assert.equal(type, "visibilitychange"); listeners.delete(fn); } };
  const win = { setInterval: (handler: () => void, ms: number) => { timers.set(timers.size + 1, { handler, ms }); return timers.size; },
    clearInterval: (id: number) => { timers.delete(id); } };
  return { doc, win, listeners, timers, fire: () => [...listeners].forEach((fn) => fn()), elapse: () => [...timers.values()].forEach((t) => t.handler()) };
}

test("status refreshes every minute and on return, only while visible", () => {
  const f = fakes();
  let refreshes = 0;
  const stop = watchVisibleRefresh(f.doc as unknown as Document, f.win, () => { refreshes++; });
  assert.equal([...f.timers.values()][0].ms, 60_000);
  f.elapse(); assert.equal(refreshes, 1);
  f.doc.visibilityState = "hidden";
  f.elapse(); f.fire(); assert.equal(refreshes, 1);
  f.doc.visibilityState = "visible";
  f.fire(); assert.equal(refreshes, 2);
  stop();
  assert.equal(f.timers.size, 0);
  assert.equal(f.listeners.size, 0);
});
