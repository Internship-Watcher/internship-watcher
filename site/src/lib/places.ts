// Reads a typed place so a state's name and its abbreviation find the same jobs.
import { STATES } from "./feed.ts";

type Matcher = (location: string) => boolean;

const NAMES = new Map(Object.entries(STATES).map(([name, abbr]) => [abbr, name]));
const CITIES: Record<string, RegExp> = {
  sf: /\bsan francisco\b/i,
  nyc: /\bnew york(?: city\b|,\s*ny\b|,\s*new york\b)|\bnyc\b/i,
};
// Abbreviations people also use for somewhere else.
const ALSO: Record<string, RegExp> = { ca: /\bcanada\b/i, la: /\blos angeles\b/i };
// Places whose name contains a state's name.
const NAME_PATTERNS: Record<string, string> = {
  virginia: "(?<!\\bwest\\s)\\bvirginia\\b",
  kansas: "\\bkansas\\b(?!\\s+city)",
  washington: "\\bwashington\\b(?!,?\\s*d\\.?c\\b)",
};

function stateMatcher(text: string): Matcher | null {
  const typedAbbr = NAMES.has(text.toUpperCase());
  const name = typedAbbr ? NAMES.get(text.toUpperCase())! : text;
  if (!Object.hasOwn(STATES, name)) return null;
  const full = new RegExp(NAME_PATTERNS[name] ?? `\\b${name}\\b`, "i");
  // Capitals only, so "in" and "or" in a sentence are not Indiana and Oregon.
  const abbr = new RegExp(`(?<![\\p{L}\\p{N}])${STATES[name]}(?![\\p{L}\\p{N}])`, "u");
  const also = typedAbbr ? ALSO[text] : undefined;
  return location => abbr.test(location) || full.test(location) || Boolean(also?.test(location));
}

/** A matcher for a state, "city, state" or a known nickname. Null means the caller matches the text itself. */
export function placeMatcher(query: string): Matcher | null {
  const text = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (Object.hasOwn(CITIES, text)) return location => CITIES[text].test(location);
  const state = stateMatcher(text);
  if (state) return state;
  // Try the longer state name first, so "Charleston, West Virginia" is not read as Virginia.
  const words = text.split(" ");
  for (const size of [2, 1]) {
    if (words.length <= size) continue;
    const inState = stateMatcher(words.slice(-size).join(" "));
    const city = words.slice(0, -size).join(" ").replace(/,$/, "");
    if (inState && city) return location => location.toLowerCase().includes(city) && inState(location);
  }
  return null;
}
