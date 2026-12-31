// Reads a typed place so a state's name and its abbreviation find the same jobs.
import { STATES } from "./feed.ts";

type Matcher = (location: string) => boolean;

const NAMES = new Map(Object.entries(STATES).map(([name, abbr]) => [abbr, name]));
const CITIES: Record<string, RegExp> = {
  sf: /\b(?:san francisco|sf)\b/i,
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

const START = "(?<![\\p{L}\\p{N}])", END = "(?![\\p{L}\\p{N}])";

/** The state's code and a pattern for its name, from either spelling. */
function readState(text: string) {
  const code = text.toUpperCase();
  const name = NAMES.get(code) ?? text;
  if (!Object.hasOwn(STATES, name)) return null;
  return { code: STATES[name], full: NAME_PATTERNS[name] ?? `\\b${name}\\b`, also: NAMES.has(code) ? ALSO[text] : undefined };
}

function stateMatcher(text: string): Matcher | null {
  const state = readState(text);
  if (!state) return null;
  // Capitals anywhere, or any case as a whole part after a comma. So "in" and "or" in a sentence,
  // or "La Jolla", are not Indiana, Oregon and Louisiana.
  const found = [new RegExp(`${START}${state.code}${END}`, "u"), new RegExp(`,\\s*${state.code}(?=\\s*(?:[,;|(\\d]|$))`, "iu"), new RegExp(state.full, "i")];
  if (state.also) found.push(state.also);
  return location => found.some(pattern => pattern.test(location));
}

/** The city must sit beside the state: "Portland, ME, Bend, OR" is not Portland, OR. */
function cityMatcher(city: string, stateText: string): Matcher | null {
  const state = readState(stateText);
  if (!state) return null;
  const name = city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), region = `(?:${START}${state.code}${END}|${state.full})`;
  const after = new RegExp(`${START}${name}(?:\\s+city)?[\\s,]+${region}`, "iu"), before = new RegExp(`${region}\\s*-\\s*${name}${END}`, "iu");
  // Some Workday sites write "US, CA, Santa Clara".
  const found = [after, before, new RegExp(`${START}us,\\s*${region},\\s*${name}${END}`, "iu")];
  if (state.code === "NY" && /^new york( city)?$/.test(city)) found.push(/\bnew york city\b|^new york$/i);
  return location => found.some(pattern => pattern.test(location));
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
    const city = words.slice(0, -size).join(" ").replace(/,$/, "");
    const matcher = city && cityMatcher(city, words.slice(-size).join(" "));
    if (matcher) return matcher;
  }
  return null;
}
