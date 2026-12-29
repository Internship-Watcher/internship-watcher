// Separate from hidden-roles.ts so the browser can sort rows without pulling in node:crypto.

/** A dismissed role. Company and title are null once the feed no longer lists it. */
export type HiddenRole = { id: string; company: string | null; title: string | null };

export function sortHiddenRoles(roles: HiddenRole[]) {
  const compare = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" });
  return [...roles].sort((a, b) => Number(a.company === null) - Number(b.company === null)
    || compare(a.company ?? "", b.company ?? "") || compare(a.title ?? "", b.title ?? "") || compare(a.id, b.id));
}
