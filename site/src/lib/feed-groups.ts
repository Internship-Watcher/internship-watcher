import { createHash } from "node:crypto";
import type { Candidate } from "./recommendation-types.ts";

export type RoleGroup = Pick<Candidate, "id" | "company" | "title" | "first_seen"> & {
  roleId: string;
  firstSeenMs: number;
  openings: Candidate[];
};

const roleIds = new WeakMap<Candidate, string>();

export function roleId(job: Candidate) {
  let id = roleIds.get(job);
  if (!id) {
    const normalized = job.title.toLowerCase().replace(/\p{P}+/gu, " ").trim().replace(/\s+/g, " ");
    id = createHash("sha256").update(JSON.stringify([job.company.toLowerCase(), normalized])).digest("base64url");
    roleIds.set(job, id);
  }
  return id;
}
