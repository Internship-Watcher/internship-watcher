// Facts the sources write in different ways. Only rules that need no judgment belong here.

// Checked by hand. Similar names are often different companies (Sierra and Sierra Nevada), so never match by prefix.
const SAME_COMPANY: Record<string, string> = {
  "palantir technologies": "palantir", "marvell technology": "marvell", "anduril industries": "anduril",
  "rocket lab usa": "rocket lab", "astranis space technologies": "astranis", "tower research capital": "tower research",
  "susquehanna international group": "susquehanna", "samsung research america (sra)": "samsung research america",
};

/** Compares company names. Show the original name to people. */
export function companyKey(name: string) {
  const lower = name.trim().toLowerCase();
  const key = lower.replace(/(?<!&),?\s+(inc|llc|l\.l\.c|corp|corporation|co|company|ltd|incorporated)\.?$/, "");
  return Object.hasOwn(SAME_COMPANY, key) ? SAME_COMPANY[key] : key;
}

const SEASON = "(summer|fall|autumn|spring|winter)";
const season = (word: string, year: string) => {
  const name = word.toLowerCase() === "autumn" ? "fall" : word.toLowerCase();
  return `${name[0].toUpperCase()}${name.slice(1)} ${year}`;
};

/** Seasons a title states with a year. With several years, a season counts only right beside its year. */
export function titleSeasons(title: string) {
  const years = new Set(title.match(/\b20\d\d\b/g));
  if (!years.size) return [];
  const [year] = years;
  const found = years.size === 1
    ? [...title.matchAll(new RegExp(`\\b${SEASON}\\b`, "gi"))].map(match => season(match[1], year))
    : [...title.matchAll(new RegExp(`\\b${SEASON}[\\s,-]*(20\\d\\d)\\b|\\b(20\\d\\d)[\\s,-]*${SEASON}\\b`, "gi"))]
      .map(match => season(match[1] ?? match[4], match[2] ?? match[3]));
  return [...new Set(found)];
}

export function cleanListingTitle(title: string) {
  return title.replace(/\s+Job Details \/ .*$/i, "");
}

export function cleanListing<T extends { title: string; terms: readonly string[] | null }>(job: T): T {
  const title = cleanListingTitle(job.title);
  const seasons = titleSeasons(title);
  if (title === job.title && !seasons.length) return job;
  return { ...job, title, terms: seasons.length ? [...new Set([...(job.terms ?? []), ...seasons])] : job.terms };
}

/** Values feeds use when a posting names no term. */
export const PLACEHOLDER_TERM = /^(n\/?a|none|null|unknown|unspecified|tbd|tba|not (listed|specified)|-+)$/i;

export function listsTerm(terms: readonly string[] | null | undefined) {
  return (terms ?? []).some((term) => term.trim() !== "" && !PLACEHOLDER_TERM.test(term.trim()));
}
