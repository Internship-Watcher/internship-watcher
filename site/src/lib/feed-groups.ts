import { hash } from "node:crypto";
import { jobKind } from "./job-kind.ts";
import { companyKey } from "./listing-text.ts";
import type { Candidate } from "./recommendation-types.ts";

export type RoleGroup = Pick<Candidate, "id" | "company" | "title" | "first_seen"> & {
  roleId: string;
  firstSeenMs: number;
  openings: Candidate[];
};

export const ROLE_ID_LENGTH = 16;
// Feeds spell the same title differently. Openings stay separate, so joining these hides nothing.
const SAME_WORD: Record<string, string> = { engineering: "engineer", jr: "junior", sr: "senior" };
type RoleLabel = Pick<Candidate, "company" | "title" | "kind">;
const roleIds = new WeakMap<RoleLabel, string>();

export function roleId(job: RoleLabel) {
  let id = roleIds.get(job);
  if (!id) {
    const normalized = job.title.toLowerCase().replace(/\p{P}+/gu, " ").trim().split(/\s+/)
      .map(word => Object.hasOwn(SAME_WORD, word) ? SAME_WORD[word] : word).join(" ");
    const parts = [companyKey(job.company), normalized];
    if (jobKind(job) === "new_grad") parts.push("new_grad");
    id = hash("sha256", JSON.stringify(parts), "base64url").slice(0, ROLE_ID_LENGTH);
    roleIds.set(job, id);
  }
  return id;
}
