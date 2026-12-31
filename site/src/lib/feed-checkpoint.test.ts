import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { checkpointResponse, fetchCheckpoint } from "./feed-checkpoint.ts";
import { createFeedLoader, type FeedUpdate } from "./versioned-feed.ts";
import type { SharedRead } from "./shared-public-cache.ts";

const now = Date.parse("2026-12-30T12:00:00Z"), DAY = 86_400_000, day = Math.floor(now / DAY);
const at = new Date(now - 1000).toISOString();
const update: FeedUpdate = { version: 1, updatedAt: now, removed: [], companies: ["Company"], jobs: [{
  id: "a", title: "Café intern", identity: "a", company: "Company", location: "", url: "https://example.test", source: "simplify",
  category: null, terms: [], member_identities: ["a"], first_seen: at, last_seen: at,
}] };
const url = (n: number | string) => new Request(`https://site.test/api/feed/checkpoint/${n}`);
const live = { VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "site.test" };

test("the published job list survives the trip and the CDN may keep it", async () => {
  const response = await checkpointResponse(url(day), String(day), now, async () => update);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control")!, /public.*s-maxage=172800/);
  const asked: string[] = [];
  const got = await fetchCheckpoint(day, live, async input => { asked.push(String(input)); return response; });
  assert.deepEqual(got, update);
  assert.deepEqual(asked, [`https://site.test/api/feed/checkpoint/${day}`]);
});

test("only today's and yesterday's addresses read the shared copy", async () => {
  let reads = 0;
  const read = async () => { reads++; return update; };
  for (const bad of [String(day + 1), String(day - 2), `0${day}`, "x", ""]) {
    assert.equal((await checkpointResponse(url(bad), bad, now, read)).status, 404);
  }
  assert.equal((await checkpointResponse(new Request(`${url(day).url}?x=1`), String(day), now, read)).status, 404,
    "a made-up query would skip the CDN's copy");
  assert.equal(reads, 0);
  assert.equal((await checkpointResponse(url(day - 1), String(day - 1), now, read)).status, 200);
});

test("a failed read is never kept", async () => {
  const response = await checkpointResponse(url(day), String(day), now, async () => { throw new Error("down"); });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("previews and local runs don't ask the live site", async () => {
  const never = async () => { throw new Error("asked"); };
  assert.equal(await fetchCheckpoint(day, {}, never), null);
  assert.equal(await fetchCheckpoint(day, { ...live, VERCEL_ENV: "preview" }, never), null);
});

function loader(published: (day: number) => Promise<unknown>) {
  const keys: string[] = [];
  const shared: SharedRead = (key, read) => { keys.push(key); return read(); };
  return { keys, load: createFeedLoader({ now: () => now, shared, published,
    head: async () => ({ version: 1, updatedAt: now }), read: async () => update, fallback: async () => { throw new Error("unused"); } }) };
}

test("a new server takes the list from the CDN and leaves the shared copy alone", async () => {
  const f = loader(async () => update);
  assert.equal((await f.load()).jobs.length, 1);
  assert.deepEqual(f.keys.filter(key => key.startsWith("feed-checkpoint")), []);
});

test("a missing, broken or invalid CDN copy falls back to the shared one", async t => {
  t.mock.method(console, "error", () => {});
  for (const published of [async () => null, async () => { throw new Error("508"); }, async () => ({ ...update, jobs: [] }), async () => "<html>"]) {
    const f = loader(published);
    assert.equal((await f.load()).jobs.length, 1);
    assert.deepEqual(f.keys.filter(key => key.startsWith("feed-checkpoint")), [`feed-checkpoint:${day}`]);
  }
});

test("every page and route keeps the settings that let them share one server", () => {
  const app = new URL("../app/", import.meta.url);
  for (const file of readdirSync(app, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    assert.doesNotMatch(readFileSync(new URL(file, app), "utf8"), /export const (maxDuration|runtime|preferredRegion)\b/,
      `${file} would get its own server, with its own copy of the job list`);
  }
});
