import { readFile } from "node:fs/promises";
import { refreshPlan } from "../src/lib/refresh-plan.ts";

async function snapshot(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

const [posting, simplify, vansh] = await Promise.all([
  snapshot(".posting-index.json"), snapshot(".simplify-status.json"), snapshot(".vanshb03-status.json"),
]);
const plan = refreshPlan(Date.now(), posting, simplify, vansh);
console.log(new Date().toISOString(), "refresh plan", plan);
if (plan !== "skip") {
  if (plan === "status") process.argv.push("--status-only");
  await import("./index-postings.mjs");
}
