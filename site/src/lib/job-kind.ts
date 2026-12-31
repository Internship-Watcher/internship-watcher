import type { JobKind } from "./database.types";

/** Old checkpoints and unknown source values are internship listings. */
export function jobKind(job: { kind?: unknown }): JobKind {
  return job.kind === "new_grad" ? "new_grad" : "internship";
}

/** Tracker joins and legacy watch aliases also work against jobs tables without a kind column. */
export function postingKind(id: string): JobKind {
  return /^(?:new_grad|simplify_new_grad|vanshb03_new_grad):/.test(id) ? "new_grad" : "internship";
}

export function trackingIdentity(identity: string, kind: JobKind) {
  return kind === "new_grad" ? `new_grad:${identity}` : identity;
}
