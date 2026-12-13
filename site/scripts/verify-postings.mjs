// Use the site's public credentials only. Never log payloads, keys or request headers.
import { createClient } from "@supabase/supabase-js";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { verifySnapshot } from "../src/lib/verify-snapshot.ts";

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
const { data, error } = await db.from("posting_snapshot").select("generated_ms,payload").eq("id", true)
  .abortSignal(AbortSignal.timeout(10000)).maybeSingle();
if (error) throw new Error(`Public snapshot read failed (${error.code || "network"}); check project, migration and read permissions`);
const summary = verifySnapshot(data, Date.now());
if (process.argv.includes("--match-local")) {
  for (const [key, file] of Object.entries({ posting: "posting-index", simplify: "simplify-status", vanshb03: "vanshb03-status" })) {
    const expected = JSON.parse(await readFile(`.${file}.json`, "utf8"));
    if (!isDeepStrictEqual(data.payload[key], expected)) throw new Error(`Published ${key} differs from this run`);
  }
}
console.log("Verified public posting snapshot", summary);
if (summary.refreshDue) {
  console.warn("Refresh due: less than 12 hours of complete coverage remain. Run Refresh website postings on main when available.");
  process.exitCode = 2;
}
