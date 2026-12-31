import { roleId } from "./feed-groups.ts";
import { sortHiddenRoles, type HiddenRole } from "./hidden-roles-order.ts";
import { memberDismissalKeys, type DismissibleJob } from "./dismissal-keys.ts";

/** Server only (roleId uses node:crypto). Older dismissals hold a job identity, so both are matched. */
export function matchHiddenRoles(dismissed: Iterable<string>, jobs: DismissibleJob[]) {
  const roles = new Map<string, HiddenRole>([...dismissed].map((id) => [id, { id, company: null, title: null }]));
  for (const job of jobs) {
    for (const id of [roleId(job), ...memberDismissalKeys(job)]) {
      if (roles.get(id)?.company === null) roles.set(id, { id, company: job.company, title: job.title });
    }
  }
  return sortHiddenRoles([...roles.values()]);
}
