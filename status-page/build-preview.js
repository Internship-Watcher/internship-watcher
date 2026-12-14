// Writes preview.html from sample-status.json using the real renderer.
import { readFileSync, writeFileSync } from "node:fs";
import { sanitize, renderPage } from "./worker.js";

const sample = JSON.parse(readFileSync(new URL("./sample-status.json", import.meta.url), "utf8"));
const html = renderPage(sanitize(sample), { now: Date.parse(sample.generated_at), refresh: false });
writeFileSync(new URL("./preview.html", import.meta.url), html);
console.log("wrote status-page/preview.html");
