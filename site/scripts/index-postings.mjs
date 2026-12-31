// Run from site/ with Node 22.18+ and the public Supabase environment.
import { refreshStatus } from "./refresh-status.mjs";
import { createClient } from "@supabase/supabase-js";
import { writeFile, rename } from "node:fs/promises";
import { boardReference } from "../src/lib/job-link.ts";
import { postingText } from "../src/lib/job-description.ts";
import { listingSignals } from "../src/lib/role-highlights.ts";
import { isSignalBoard, signalEndpoint } from "../src/lib/new-postings.ts";

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
const started = Date.now();
const since = new Date(started - 45 * 86400000).toISOString();
const feedIds = new Set();
const boards = new Map();
let total = 0;
for (;;) {
  const { data, error } = await db.from("feed_jobs").select("id,url").gte("last_seen", since)
    .order("id").range(total, total + 999);
  if (error) throw error;
  if (!data.length) break;
  total += data.length;
  for (const row of data) {
    feedIds.add(row.id);
    const ref = boardReference(row.id, row.url);
    // Detail-only sources have no bulk endpoint. Never crawl individual pages here.
    if (!ref || !isSignalBoard(ref.source)) continue;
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
const checkedIds = new Set();
let failed = 0;
async function worker() {
  while (queue.length) {
    const { source, board, ids } = queue.shift();
    try {
      const res = await fetch(signalEndpoint(source, board), { redirect: "error", signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      for (const posting of data.jobs ?? data) {
        const keys = ids.get(String(posting.id));
        if (!keys) continue;
        const text = postingText(source, posting);
        if (!text) continue;
        const signals = listingSignals(text);
        for (const key of keys) checkedIds.add(key);
        if (signals.pay || signals.sponsorship) for (const key of keys) matches.set(key, signals);
      }
    } catch (error) {
      failed++;
      if (failed <= 5) console.warn(source, board, error.message);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
const checked = checkedIds.size;
if (!checked || failed > boards.size / 4) throw new Error("Incomplete scan, keeping the previous index");
const index = { started, updated: Date.now(), checked, total, failed, jobs: Object.fromEntries(matches) };
const file = ".posting-index.json";
await writeFile(file + ".tmp", JSON.stringify(index));
await rename(file + ".tmp", file);
if (process.argv.includes("--publish-coverage")) {
  await writeFile(file + ".coverage", JSON.stringify({ updated: index.updated, started, checked: [...checkedIds] }));
}
console.log({ checked, failed, matches: matches.size, welcome: [...matches.values()].filter(v => v.sponsorship === "welcome").length });
