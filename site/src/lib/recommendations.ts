// Pure ranking for the "For you" shortlist. The caller has already applied degree level, closed rows
// and explicit feed filters; this module applies the saved preferences and orders what is left.
import { CATEGORIES, inferCategory, type Category } from "./classify.ts";
import { memberDismissalKeys } from "./dismissal-keys.ts";
import type { JobKind } from "./database.types";
import { jobKind } from "./job-kind.ts";
import { roleId, type RoleGroup } from "./feed-groups.ts";
import { companyKey, PLACEHOLDER_TERM } from "./listing-text.ts";
import { placeMatcher } from "./places.ts";
import type { Candidate, PickedRole, Profile } from "./recommendation-types.ts";

const LIMIT = 10;

// Saved-category similarity never scores; it only breaks ties between equal scores.
const WEIGHT = { role: 40, category: 30, term: 12, location: 8, company: 4 } as const;

function clean(values: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values ?? []) {
    const value = (raw ?? "").trim().replace(/\s+/g, " ");
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function phraseRegex(phrase: string): RegExp {
  const body = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "iu");
}

type Phrase = { text: string; regex: RegExp };
function phrases(values: readonly string[] | null | undefined): Phrase[] {
  return clean(values).map((text) => ({ text, regex: phraseRegex(text) }));
}

function firstMatch(list: Phrase[], text: string): string | null {
  for (const phrase of list) if (phrase.regex.test(text)) return phrase.text;
  return null;
}

function preferredCategories(values: readonly string[] | null | undefined): Set<Category> {
  const out = new Set<Category>();
  for (const value of clean(values)) {
    const found = CATEGORIES.find((category) => category.toLowerCase() === value.toLowerCase());
    if (found) out.add(found);
  }
  return out;
}

function savedCategorySet(profile: Profile): Set<Category> {
  const out = new Set<Category>();
  for (const item of profile.saved) {
    const category = inferCategory(item.title ?? "", item.category);
    if (category) out.add(category);
  }
  return out;
}

/** True when saved preferences or saved jobs carry a positive signal. Exclusions, toggles and default top companies do not count. */
export function hasPreferences(profile: Profile, kind: JobKind = "internship"): boolean {
  const p = profile.preferences;
  return clean(p.roles).length > 0 || clean(p.locations).length > 0 || (kind === "internship" && clean(p.terms).length > 0)
    || preferredCategories(p.categories).size > 0 || savedCategorySet(profile).size > 0;
}

type Scored = { job: Candidate; role?: RoleGroup; score: number; similar: boolean; time: number; reasons: string[] };

export function rankRecommendations(candidates: Candidate[], profile: Profile, now: number, groups?: ReadonlyMap<string, RoleGroup>): PickedRole[] {
  if (!hasPreferences(profile)) return [];
  const prefs = profile.preferences;
  const roles = phrases(prefs.roles);
  const locations = clean(prefs.locations).map((text) => {
    const place = placeMatcher(text), phrase = phraseRegex(text);
    return { text, matches: place ?? ((location: string) => phrase.test(location)) };
  });
  const excluded = phrases(prefs.exclude_roles);
  const categories = preferredCategories(prefs.categories);
  const terms = clean(prefs.terms).map((term) => term.toLowerCase());
  const topCompanies = new Set(profile.topCompanies.map(companyKey).filter(Boolean));

  const savedCategories = savedCategorySet(profile);
  const dismissed = profile.dismissed;

  const scored: Scored[] = [];
  const isTracked = (job: Candidate) => profile.tracked.has(job.identity)
    || job.member_identities.some(identity => profile.tracked.has(identity));
  for (const job of candidates) {
    if (isTracked(job)) continue;
    if (dismissed?.size && [...memberDismissalKeys(job)].some(id => dismissed.has(id))) continue;
    const role = groups?.get(roleId(job));
    if (role && dismissed?.has(role.roleId)) continue;
    const title = job.title ?? "";
    if (firstMatch(excluded, title)) continue;

    const isTop = topCompanies.has(companyKey(job.company ?? ""));
    if (prefs.only_top_companies && topCompanies.size && !isTop) continue;

    // Term policy: a listed term must match; an unlisted one passes only when unknown terms are kept.
    let termMatch: string | null = null;
    if (terms.length && jobKind(job) === "internship") {
      const jobTerms = clean(job.terms).filter((term) => !PLACEHOLDER_TERM.test(term));
      if (jobTerms.length) {
        termMatch = jobTerms.find((term) => terms.includes(term.toLowerCase())) ?? null;
        if (!termMatch) continue;
      } else if (!prefs.keep_unknown_terms) continue;
    }

    const roleMatch = firstMatch(roles, title);
    const category = inferCategory(title, job.category);
    const categoryMatch = category && categories.has(category) ? category : null;
    const locationMatch = locations.find(({ matches }) => matches(job.location ?? ""))?.text ?? null;
    const similar = !categoryMatch && category !== null && savedCategories.has(category);
    if (!roleMatch && !categoryMatch && !termMatch && !locationMatch && !similar) continue;

    let score = 0;
    if (roleMatch) score += WEIGHT.role;
    if (categoryMatch) score += WEIGHT.category;
    if (termMatch) score += WEIGHT.term;
    if (locationMatch) score += WEIGHT.location;
    if (isTop) score += WEIGHT.company;

    const reasons: string[] = [];
    if (roleMatch) reasons.push(`Matches “${roleMatch}”`);
    else if (categoryMatch) reasons.push(categoryMatch);
    if (termMatch) reasons.push(termMatch);
    if (locationMatch) reasons.push(locationMatch);
    if (similar && !roleMatch && !termMatch && !locationMatch) reasons.push(`Similar to saved ${category} roles`);
    if (isTop) reasons.push("Top company");

    const parsed = role?.firstSeenMs ?? Date.parse(job.first_seen);
    scored.push({ job, role, score, similar: category !== null && savedCategories.has(category), time: Number.isFinite(parsed) ? Math.min(parsed, now) : 0, reasons: reasons.slice(0, 2) });
  }

  scored.sort((a, b) => b.score - a.score || Number(b.similar) - Number(a.similar) || b.time - a.time || (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0));

  const fits = new Set(scored.map(({ job }) => job));
  const seen = new Set<string>();
  const picked: PickedRole[] = [];
  for (const { job, role, reasons } of scored) {
    const key = role?.roleId ?? (job.identity || job.id);
    if (seen.has(key) || seen.has(job.id)) continue;
    seen.add(key);
    seen.add(job.id);
    picked.push({ job, reasons, openings: role?.openings.filter(opening => fits.has(opening) || isTracked(opening)) });
    if (picked.length === LIMIT) break;
  }
  return picked;
}
