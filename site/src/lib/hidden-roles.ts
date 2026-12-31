import { roleId } from "./feed-groups.ts";
import { sortHiddenRoles, type HiddenRole } from "./hidden-roles-order.ts";
import type { Candidate } from "./recommendation-types.ts";

/** Server only (roleId uses node:crypto). Older dismissals hold a job identity, so both are matched. */
export function matchHiddenRoles(dismissed: Iterable<string>, jobs: Pick<Candidate, "company" | "title" | "identity">[]) {
  const roles = new Map<string, HiddenRole>([...dismissed].map((id) => [id, { id, company: null, title: null }]));
  for (const job of jobs) {
    for (const id of [roleId(job), job.identity]) {
      if (roles.get(id)?.company === null) roles.set(id, { id, company: job.company, title: job.title });
    }
  }
  return sortHiddenRoles([...roles.values()]);
}
