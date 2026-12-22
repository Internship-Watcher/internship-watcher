import { createHash } from "node:crypto";
import type { Candidate } from "./recommendation-types.ts";

export type RoleGroup = Candidate & { roleId: string; openings: Candidate[] };

export function roleId({ company, title }: Pick<Candidate, "company" | "title">) {
  const normalized = title.toLowerCase().replace(/\p{P}+/gu, " ").trim().replace(/\s+/g, " ");
  return createHash("sha256").update(JSON.stringify([company.toLowerCase(), normalized])).digest("base64url");
}

function later(a: Candidate, b: Candidate) {
  return Date.parse(b.first_seen) - Date.parse(a.first_seen) || (a.first_seen < b.first_seen ? 1 : a.first_seen > b.first_seen ? -1 : 0);
}

export function groupRoles(jobs: Candidate[]): RoleGroup[] {
  const groups = new Map<string, Candidate[]>();
  for (const job of jobs) {
    const key = roleId(job);
    const openings = groups.get(key);
    if (openings) openings.push(job);
    else groups.set(key, [job]);
  }
  return [...groups].map(([roleId, openings]) => {
    openings.sort(later);
    return { ...openings[0], roleId, openings, first_seen: openings.at(-1)!.first_seen };
  }).sort(later);
}
