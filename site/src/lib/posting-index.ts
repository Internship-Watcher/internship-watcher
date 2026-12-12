import { readFile } from "node:fs/promises";
import type { ListingSignals } from "./role-highlights";

type PostingIndex = {
  updated: number;
  checked: number;
  total: number;
  jobs: Record<string, ListingSignals>;
};

export async function readPostingIndex(now: number): Promise<PostingIndex | null> {
  try {
    const index: PostingIndex = JSON.parse(await readFile(".posting-index.json", "utf8"));
    if (!index.jobs || !index.checked || !(now - index.updated < 48 * 3600_000)) return null;
    return index;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Posting index unavailable", error);
    return null;
  }
}

async function sourceStatus(source: string, now: number) {
  try {
    const data = JSON.parse(await readFile(`.${source}-status.json`, "utf8"));
    if (now - data.updated >= 48 * 3600_000 || !Number.isFinite(data.updated) || data.updated > now) return null;
    const valid = (ids: unknown): ids is string[] => Array.isArray(ids)
      && ids.every(id => typeof id === "string" && id.startsWith(source + ":"));
    if (valid(data.closed) && valid(data.offers)) return { closed: data.closed, offers: data.offers };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Listing status unavailable", error);
  }
  return null;
}

export async function readFeedIndex(now: number) {
  const [index, simplify, vansh] = await Promise.all([
    readPostingIndex(now), sourceStatus("simplify", now), sourceStatus("vanshb03", now),
  ]);
  const closed = [...(simplify?.closed ?? []), ...(vansh?.closed ?? [])];
  if (index) {
    for (const id of [...(simplify?.offers ?? []), ...(vansh?.offers ?? [])]) {
      // Never promote a conflicting employer statement to a positive match.
      if (!index.jobs[id]?.sponsorship) index.jobs[id] = { ...index.jobs[id], sponsorship: "welcome", viaFeed: true };
    }
    for (const id of closed) delete index.jobs[id];
  }
  return { index, closed };
}
