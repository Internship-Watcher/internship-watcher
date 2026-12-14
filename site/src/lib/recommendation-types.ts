import type { Database } from "./database.types";

export type Candidate = Database["public"]["Views"]["feed_jobs"]["Row"];
export type Preferences = Pick<Database["public"]["Tables"]["user_preferences"]["Row"],
  "roles" | "locations" | "terms" | "exclude_roles" | "categories" | "keep_unknown_terms" | "only_top_companies">;
export type Profile = {
  preferences: Preferences;
  topCompanies: string[];
  dismissed?: Set<string>;
  tracked: Set<string>;
  saved: { title: string; category: string | null }[];
};
export type PickedRole = { job: Candidate; reasons: string[] };
