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
