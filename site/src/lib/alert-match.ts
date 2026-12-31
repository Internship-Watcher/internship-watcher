import { graduateOnly, inferCategory } from "./classify.ts";
import { PLACEHOLDER_TERM } from "./listing-text.ts";
import { placeMatcher } from "./places.ts";

export type AlertJob = {
  title: string | null;
  location: string | null;
  terms: readonly string[] | null;
  category: string | null;
  top?: boolean;
};

export type AlertPrefs = {
  roles: readonly string[] | null;
  locations: readonly string[] | null;
  terms: readonly string[] | null;
  excludeRoles: readonly string[] | null;
  categories: readonly string[] | null;
  keepUnknownTerms: boolean;
};

function clean(values: readonly string[] | null): string[] {
  return (values ?? []).filter(value => typeof value === "string").map(value => value.trim().replace(/\s+/g, " ")).filter(Boolean);
}

function phrase(value: string): RegExp {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu");
}

export function alertFilterProblem(prefs: AlertPrefs, scope: "matches" | "top", onlyTopCompanies: boolean): "no_filters" | null {
  if (scope === "top" || onlyTopCompanies) return null;
  return [prefs.roles, prefs.categories, prefs.locations, prefs.terms].some(values => clean(values).length)
    ? null : "no_filters";
}

/** A filter was saved but none of it can be read. Ignoring it would send jobs the person never asked for. */
function unreadable(values: readonly unknown[] | null) {
  return Boolean(values?.length) && values!.every(value => typeof value !== "string");
}

/** Compile once per preference set when matching a batch or preview. */
export function alertMatcher(prefs: AlertPrefs): (job: AlertJob) => boolean {
  if ([prefs.roles, prefs.categories, prefs.locations, prefs.terms].some(unreadable)) return () => false;
  const excluded = clean(prefs.excludeRoles).map(phrase);
  const roles = clean(prefs.roles).map(phrase);
  const categories = new Set(clean(prefs.categories).map(value => value.toLowerCase()));
  const locations = clean(prefs.locations).map(value => {
    const literal = phrase(value);
    return placeMatcher(value) ?? ((location: string) => literal.test(location));
  });
  const terms = new Set(clean(prefs.terms).map(value => value.toLowerCase()));
  return job => {
    const title = job.title ?? "";
    if (graduateOnly(title)) return false;
    if (excluded.some(pattern => pattern.test(title))) return false;
    if (roles.length || categories.size) {
      const category = inferCategory(title, job.category);
      if (!roles.some(pattern => pattern.test(title)) && !categories.has(category?.toLowerCase() ?? "")) return false;
    }
    if (locations.length) {
      const location = job.location?.trim() ?? "";
      if (!location || PLACEHOLDER_TERM.test(location) || !locations.some(matches => matches(location))) return false;
    }
    if (terms.size) {
      const listed = clean(job.terms).filter(value => !PLACEHOLDER_TERM.test(value));
      if (listed.length ? !listed.some(value => terms.has(value.toLowerCase())) : !prefs.keepUnknownTerms) return false;
    }
    return Boolean(roles.length || categories.size || locations.length || terms.size || job.top);
  };
}

export function isAlertMatch(job: AlertJob, prefs: AlertPrefs): boolean {
  return alertMatcher(prefs)(job);
}
