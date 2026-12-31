import { postingText } from "./job-description.ts";
import { boardReference } from "./job-link.ts";
import { listingSignals, type ListingSignals } from "./role-highlights.ts";

type Candidate = { id: string; url: string };
type BoardFetch = (url: string, options: { redirect: "error"; signal: AbortSignal }) => Promise<Response>;
type Source = "greenhouse" | "lever" | "ashby";
type Group = { source: Source; board: string; ids: Map<string, string[]> };
export type ScannedSignals = { job_id: string; scanned_ms: number; signals: ListingSignals };

// Covers a day of August to October postings, or a batch of newly added boards, in one run.
const MAX_JOBS = 300;
const SCAN_MS = 30_000;
const REQUEST_MS = 4_000;

export function isSignalBoard(source: string): source is Source {
  return source === "greenhouse" || source === "lever" || source === "ashby";
}

export function signalEndpoint(source: Source, board: string, job?: string) {
  const path = job ? `/${job}` : "";
  if (source === "greenhouse") {
    return `https://boards-api.greenhouse.io/v1/boards/${board}/jobs${path}?${job ? "" : "content=true&"}pay_transparency=true`;
  }
  if (source === "lever") return `https://api.lever.co/v0/postings/${board}${path}?mode=json`;
  return `https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`;
}

export function newPostingGroups(rows: Candidate[]) {
  const groups = new Map<string, Group>();
  let eligible = 0;
  for (const { id, url } of new Map(rows.map(row => [row.id, row])).values()) {
    if (/^(workday|jobright|smartrecruiters|oracle):/.test(id)) continue;
    const ref = boardReference(id, url);
    if (!ref || !isSignalBoard(ref.source)) continue;
    if (++eligible > MAX_JOBS) continue;
    const { source, board, job } = ref;
    const key = `${source}:${board}`;
    const group = groups.get(key) ?? { source, board, ids: new Map<string, string[]>() };
    group.ids.set(job, [...(group.ids.get(job) ?? []), id]);
    groups.set(key, group);
  }
  return { eligible, groups: [...groups.values()] };
}

export async function scanNewPostings(candidates: Candidate[], { fetchBoard = fetch, now = () => performance.now() }:
  { fetchBoard?: BoardFetch; now?: () => number } = {}) {
  const { eligible, groups } = newPostingGroups(candidates);
  const deadline = now() + SCAN_MS;
  const rows: ScannedSignals[] = [];
  let attempted = 0, failed = 0;
  async function worker() {
    while (groups.length && now() < deadline) {
      const { source, board, ids } = groups.shift()!;
      attempted += [...ids.values()].reduce((count, keys) => count + keys.length, 0);
      // Greenhouse and Lever have smaller detail responses for a single distinct posting.
      const job = source !== "ashby" && ids.size === 1 ? ids.keys().next().value : undefined;
      try {
        const response = await fetchBoard(signalEndpoint(source, board, job), {
          redirect: "error",
          signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_MS, Math.ceil(deadline - now())))),
        });
        if (!response.ok) throw new Error("Board unavailable");
        const scanned_ms = Date.now();
        const data = await response.json();
        const postings = job ? [data] : source === "lever" ? data : data?.jobs;
        if (!Array.isArray(postings) || (job && (!data || String(data.id) !== job))) {
          throw new Error("Invalid board response");
        }
        for (const posting of postings) {
          if (now() >= deadline) break;
          if (!posting || !["number", "string"].includes(typeof posting.id)) continue;
          const keys = ids.get(String(posting.id));
          if (!keys) continue;
          try {
            const body = postingText(source, posting);
            if (!body) continue;
            const signals = listingSignals(body);
            for (const job_id of keys) rows.push({ job_id, scanned_ms, signals });
            ids.delete(String(posting.id));
          } catch {
            // A malformed posting does not invalidate the other jobs on its board.
          }
        }
      } catch {
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, groups.length) }, worker));
  return { eligible, attempted, checked: rows.length, failed, rows };
}
