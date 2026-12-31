import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants } from "node:zlib";

export type SharedRead = <T>(key: string, read: () => Promise<T>) => Promise<T>;

const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);
// Leave space for Next's JSON envelope and the base64 representation.
const MAX_ENCODED_BYTES = 1_900_000;
const pending = new Map<string, Promise<unknown>>();

type Parts = { digest: string; count: number };
const digestOf = (packed: string) => createHash("sha256").update(packed).digest("hex");

class ReplacedItem extends Error {}

export const readSharedPublic: SharedRead = async <T>(key: string, read: () => Promise<T>) => {
  if (process.env.VERCEL !== "1") return read();
  // Include the project URL so previews against another database cannot share values.
  const scoped = `public-data-v2:${process.env.NEXT_PUBLIC_SUPABASE_URL}:${key}`;
  const existing = pending.get(scoped);
  if (existing) return existing as Promise<T>;

  const request = (async () => {
    const { unstable_cache } = await import("next/cache.js");
    const cached = <V>(part: string, load: () => Promise<V>) =>
      unstable_cache(load, [scoped, part])();
    let fresh: { value: T } | undefined;
    let packing: Promise<string> | undefined;
    const pack = () => packing ??= (async () => {
      const value = await read();
      fresh = { value };
      return (await compress(JSON.stringify(value), {
        // Vercel bills cache reads by size. At three times today's jobs, 9 stores a third less than 4
        // and still packs in about 0.15 seconds, once per version.
        params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
      })).toString("base64");
    })();

    const root = await cached<string | Parts>("root", async () => {
      const packed = await pack();
      if (packed.length <= MAX_ENCODED_BYTES) return packed;
      return { digest: digestOf(packed), count: Math.ceil(packed.length / MAX_ENCODED_BYTES) };
    });
    let encoded: string;
    if (typeof root === "string") {
      encoded = root;
    } else {
      try {
        const parts = await Promise.all(Array.from({ length: root.count }, (_, index) =>
          cached(`part:${root.digest}:${index}`, async () => {
            const packed = await pack();
            if (digestOf(packed) !== root.digest) throw new ReplacedItem();
            const start = index * MAX_ENCODED_BYTES;
            return packed.slice(start, start + MAX_ENCODED_BYTES);
          })));
        encoded = parts.join("");
      } catch (error) {
        // A moving checkpoint can change after a chunk is evicted. Serve the
        // new complete value and never cache its pieces under the old digest.
        if (error instanceof ReplacedItem && fresh) return fresh.value;
        throw error;
      }
    }
    if (fresh) return fresh.value;
    return JSON.parse((await decompress(Buffer.from(encoded, "base64"))).toString("utf8")) as T;
  })().finally(() => { pending.delete(scoped); });
  pending.set(scoped, request);
  return request;
};

export const cacheSlot = (now: number, interval: number) => Math.floor(now / interval);
export const PUBLIC_CHECK_MS = 5 * 60_000;
