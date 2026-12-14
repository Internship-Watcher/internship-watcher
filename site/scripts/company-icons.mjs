// Manual maintenance only. Never fetch third-party icons during a build or page view.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import sharp from "sharp";

const domains = JSON.parse(await readFile(new URL("../src/lib/company-domains.json", import.meta.url)));
const directory = new URL("../public/companies/", import.meta.url);
await mkdir(directory, { recursive: true });
const queue = [...new Set(Object.values(domains))];
async function worker() {
  while (queue.length) {
    const domain = queue.shift();
    if (!/^[a-z0-9.-]+\.[a-z]+$/.test(domain)) throw Error("Invalid domain");
    const file = new URL(domain + ".png", directory);
    if (existsSync(file) && !process.argv.includes("--refresh")) continue;
    for (const host of [domain, "www." + domain]) {
      try {
        const res = await fetch("https://www.google.com/s2/favicons?sz=128&domain=" + host, { signal: AbortSignal.timeout(10000) });
        if (!res.ok || !/^image\/(png|jpeg|webp|gif)\b/.test(res.headers.get("content-type") ?? "")) throw Error(res.status + " " + res.headers.get("content-type"));
        const icon = sharp(Buffer.from(await res.arrayBuffer()), { limitInputPixels: 512 * 512 });
        const { width, height } = await icon.metadata();
        if (Math.min(width, height) < 16) throw Error("Too small");
        const png = await icon.resize(72, 72, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
        await writeFile(file, png);
        break;
      } catch (error) {
        if (host === domain) continue;
        console.warn(domain, error.message);
        process.exitCode = 1;
      }
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
