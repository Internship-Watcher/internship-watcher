import { rename, writeFile } from "node:fs/promises";
import { aggregateStatus } from "../src/lib/listing-status.ts";

export async function refreshStatus(feedIds) {
  const sources = { simplify: "SimplifyJobs", vanshb03: "vanshb03" };
  const results = await Promise.allSettled(Object.entries(sources).map(async ([source, org]) => {
    const url = `https://raw.githubusercontent.com/${org}/Summer2027-Internships/dev/.github/scripts/listings.json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: "error" });
    if (!res.ok) throw new Error(`${source} returned ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) throw new Error(`Empty ${source} response`);
    const status = aggregateStatus(source, rows, feedIds);
    const path = `.${source}-status.json`;
    await writeFile(path + ".tmp", JSON.stringify({ updated: Date.now(), ...status }));
    await rename(path + ".tmp", path);
    console.log(source, status.closed.length, "inactive,", status.offers.length, "sponsorship offers");
  }));
  for (const result of results) {
    if (result.status === "rejected") {
      console.warn("Keeping prior status until expiry:", result.reason.message);
      process.exitCode = 1;
    }
  }
}
