import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants } from "node:zlib";
import { cacheSlot } from "./shared-public-cache.ts";
import { CHECKPOINT_MS } from "./versioned-feed.ts";

const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);
const PATH = "/api/feed/checkpoint/";
const refuse = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

/** One day's public job list, for our own servers. Vercel bills each read of its Data Cache by size, but not its CDN's copy. */
export async function checkpointResponse(request: Request, slot: string, now: number, read: (day: number) => Promise<unknown>) {
  const today = cacheSlot(now, CHECKPOINT_MS);
  const day = [today, today - 1].find(value => String(value) === slot);
  // Any other address would skip the CDN's copy.
  if (day === undefined || new URL(request.url).search) return refuse(404);
  try {
    // Packed here because Vercel limits a response to 4.5 MB before its own compression.
    const body = await compress(JSON.stringify(await read(day)), { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
    return new Response(new Uint8Array(body), { headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=0, s-maxage=172800",
      "Vercel-CDN-Cache-Control": "public, s-maxage=172800",
    } });
  } catch (error) {
    console.error("Feed checkpoint unavailable", error);
    return refuse(503);
  }
}

/** The CDN's copy, or null where there is no live site to ask. */
export async function fetchCheckpoint(day: number, env: Record<string, string | undefined> = process.env,
  get: typeof fetch = fetch): Promise<unknown> {
  // Preview addresses need a Vercel sign-in, and could be using another database.
  if (env.VERCEL_ENV !== "production" || !env.VERCEL_PROJECT_PRODUCTION_URL) return null;
  const response = await get(`https://${env.VERCEL_PROJECT_PRODUCTION_URL}${PATH}${day}`,
    { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Feed checkpoint returned ${response.status}`);
  const packed = Buffer.from(await response.arrayBuffer());
  return JSON.parse((await decompress(packed, { maxOutputLength: 64 * 1024 * 1024 })).toString("utf8"));
}
