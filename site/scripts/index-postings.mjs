// Run from site/ with Node 22.18+ and the public Supabase environment.
import { refreshStatus } from "./refresh-status.mjs";
import { createClient } from "@supabase/supabase-js";
import { writeFile, rename } from "node:fs/promises";
import { boardReference } from "../src/lib/job-link.ts";
import { postingText } from "../src/lib/job-description.ts";
import { listingSignals } from "../src/lib/role-highlights.ts";

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
const since = new Date(Date.now() - 45 * 86400000).toISOString();
const feedIds = new Set();
const boards = new Map();
let total = 0;
for (;;) {
  const { data, error } = await db.from("feed_jobs").select("id,url").gte("first_seen", since)
    .order("id").range(total, total + 999);
  if (error) throw error;
  if (!data.length) break;
  total += data.length;
  for (const row of data) {
    feedIds.add(row.id);
    const ref = boardReference(row.id, row.url);
    // Detail-only sources have no bulk endpoint. Never crawl individual pages here.
    if (!ref || !["greenhouse", "lever", "ashby"].includes(ref.source)) continue;
    const { source, board, job } = ref;
    const key = source + ":" + board;
    if (!boards.has(key)) boards.set(key, { source, board, ids: new Map() });
    const { ids } = boards.get(key);
    ids.set(job, [...(ids.get(job) ?? []), row.id]);
  }
}
await refreshStatus(feedIds);
if (process.argv.includes("--status-only")) process.exit(process.exitCode ?? 0);
const queue = [...boards.values()];
console.log(total, "roles across", queue.length, "supported boards");
const matches = new Map();
let checked = 0, failed = 0;
async function worker() {
  while (queue.length) {
    const { source, board, ids } = queue.shift();
    try {
      const endpoint = {
        greenhouse: `https://boards-api.greenhouse.io/v1/boards/${board}/jobs?content=true&pay_transparency=true`,
        lever: `https://api.lever.co/v0/postings/${board}?mode=json`,
        ashby: `https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`,
      }[source];
      const res = await fetch(endpoint, { redirect: "error", signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      for (const posting of data.jobs ?? data) {
        const keys = ids.get(String(posting.id));
        if (!keys) continue;
        const text = postingText(source, posting);
        if (!text) continue;
        checked += keys.length;
        const signals = listingSignals(text);
        if (signals.pay || signals.sponsorship) for (const key of keys) matches.set(key, signals);
      }
    } catch (error) {
      failed++;
      if (failed <= 5) console.warn(source, board, error.message);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
if (!checked || failed > boards.size / 4) throw new Error("Incomplete scan, keeping the previous index");
const index = { updated: Date.now(), checked, total, failed, jobs: Object.fromEntries(matches) };
const file = ".posting-index.json";
await writeFile(file + ".tmp", JSON.stringify(index));
await rename(file + ".tmp", file);
console.log({ checked, failed, matches: matches.size, welcome: [...matches.values()].filter(v => v.sponsorship === "welcome").length });
