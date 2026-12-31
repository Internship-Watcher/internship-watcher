import { roleId } from "./feed-groups.ts";
import { cleanListingTitle } from "./listing-text.ts";
import type { Candidate } from "./recommendation-types.ts";

export type DismissibleJob = Pick<Candidate, "company" | "title" | "identity" | "member_role_labels">
  & Partial<Pick<Candidate, "member_identities">>;

/** Role IDs reflect the displayed spelling. Older hides can also use a posting identity. */
export function* memberDismissalKeys(job: DismissibleJob) {
  yield job.identity;
  yield* job.member_identities ?? [];
  for (const label of job.member_role_labels ?? []) {
    const title = cleanListingTitle(label.title);
    yield roleId(title === label.title ? label : { ...label, title });
  }
}
