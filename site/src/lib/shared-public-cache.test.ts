import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { readSharedPublic } from "./shared-public-cache.ts";

test("oversized compressed values share several cache items under 2 MB", async () => {
  type Value = { data: { body: string } };
  const entries = new Map<string, { value: Value }>();
  const next = globalThis as typeof globalThis & {
    __incrementalCache?: unknown; AsyncLocalStorage?: typeof AsyncLocalStorage;
  };
  const previousCache = next.__incrementalCache;
  const previousStorage = next.AsyncLocalStorage;
  next.AsyncLocalStorage = AsyncLocalStorage;
  const previousVercel = process.env.VERCEL;
  next.__incrementalCache = {
    generateSimpleCacheKey: async (key: string) => key,
    get: async (key: string) => entries.get(key),
    set: async (key: string, value: Value) => { entries.set(key, { value }); },
  };
  process.env.VERCEL = "1";

  try {
    const value = { payload: randomBytes(1_600_000).toString("base64") };
    let upstreamReads = 0;
    const read = async () => { upstreamReads++; return value; };
    assert.deepEqual(await readSharedPublic("oversize-test", read), value);
    assert.deepEqual(await readSharedPublic("oversize-test", read), value);
    assert.equal(upstreamReads, 1);
    assert.ok(entries.size > 1);
    for (const { value: entry } of entries.values()) {
      assert.ok(Buffer.byteLength(JSON.stringify(entry)) < 2_000_000);
    }
    entries.clear();
    assert.deepEqual(await readSharedPublic("oversize-test", read), value);
    assert.equal(upstreamReads, 2);
  } finally {
    next.__incrementalCache = previousCache;
    next.AsyncLocalStorage = previousStorage;
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  }
});
