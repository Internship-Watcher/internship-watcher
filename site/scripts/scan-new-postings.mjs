// The workflow installs only entities when this step has candidates.
import { readFile } from "node:fs/promises";
import { scanNewPostings } from "../src/lib/new-postings.ts";

const rows = JSON.parse(await readFile(process.argv[2], "utf8"));
console.log(JSON.stringify(await scanNewPostings(rows)));
