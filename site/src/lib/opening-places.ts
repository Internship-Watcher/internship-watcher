import { STATES } from "./feed.ts";

const ALIASES: Record<string, string> = { sf: "San Francisco, CA", nyc: "New York, NY" };

/** "SF", "San Francisco, California" and "San Francisco, CA, United States" are one place. */
export function placeName(location: string) {
  const parts = location.split(",").map(part => part.trim()).filter(Boolean);
  if (parts.length > 1 && /^(united states( of america)?|usa|u\.s\.a?\.?|us)$/i.test(parts.at(-1)!)) parts.pop();
  const last = parts.length - 1;
  if (last > 0) parts[last] = STATES[parts[last].toLowerCase()] ?? parts[last];
  const name = parts.join(", ");
  return ALIASES[name.toLowerCase()] ?? (name || "Location unavailable");
}

/** Groups openings by place. Input is newest first, so places and their openings stay newest first. */
export function openingPlaces<T extends { location: string }>(openings: T[]) {
  const places = new Map<string, { location: string; openings: T[] }>();
  for (const opening of openings) {
    const location = placeName(opening.location);
    const place = places.get(location.toLowerCase());
    if (place) place.openings.push(opening);
    else places.set(location.toLowerCase(), { location, openings: [opening] });
  }
  return [...places.values()];
}
