/** Waits for a pause in the edits, then runs only the newest save. */
export function delayedSave(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => Promise<void>) | null = null;

  /** Drops the waiting save. Returns whether there was one. */
  function cancel() {
    const waiting = pending !== null;
    clearTimeout(timer);
    pending = null;
    return waiting;
  }
  /** Runs the waiting save now, for when the page is about to go away. */
  async function flush() {
    const save = pending;
    cancel();
    await save?.();
  }
  function schedule(save: () => Promise<void>) {
    cancel();
    pending = save;
    timer = setTimeout(() => void flush(), ms);
  }
  return { schedule, flush, cancel };
}
