import assert from "node:assert/strict";
import { test } from "node:test";
import type { Candidate } from "./recommendation-types.ts";
import { createFeedLoader, type FeedUpdate } from "./versioned-feed.ts";
import { createPostingLoader } from "./posting-loader.ts";
import type { SharedRead } from "./shared-public-cache.ts";

const now = Date.parse("2026-12-30T12:00:00Z");
const first = new Date(now - 1000).toISOString();
const job = (id: string, title = id): Candidate => ({
  id, title, identity: id, company: "Company", location: "", url: "https://example.test", source: "simplify",
  category: null, terms: [], member_identities: [id], first_seen: first, last_seen: first,
});

function sharedCache() {
  const entries = new Map<string, Promise<unknown>>();
  const shared: SharedRead = async (key, read) => {
    let entry = entries.get(key);
    if (!entry) {
      entry = read().catch(error => { entries.delete(key); throw error; });
      entries.set(key, entry);
    }
    return entry as ReturnType<typeof read>;
  };
  return { shared, clear: () => entries.clear() };
}

function fixture() {
  const cache = sharedCache();
  const reads: (number | null)[] = [];
  const fallback = { jobs: [job("fallback")], companies: [] };
  let time = now;
  let head = { version: 1, updatedAt: now };
  let full = [job("a"), job("b")];
  let changes: Omit<FeedUpdate, "version" | "updatedAt"> = { jobs: [], removed: [] };
  let missing = false;
  let fallbacks = 0;
  const server = () => createFeedLoader({
    now: () => time, shared: cache.shared,
    head: async () => missing ? null : head,
    read: async (since) => {
      reads.push(since);
      return { ...head, ...(since === null ? { jobs: full, removed: [], companies: ["Company"] } : changes) };
    },
    fallback: async () => { fallbacks++; return fallback; },
  });
  return { ...cache, reads, server, fallbacks: () => fallbacks,
    missing: () => { missing = true; },
    advance(jobs: Candidate[], diff: typeof changes) {
      time += 10 * 60_000;
      head = { version: head.version + 1, updatedAt: time };
      full = jobs;
      changes = diff;
    },
    tick() { time += 10 * 60_000; },
  };
}

test("servers share a checkpoint and a delta, then apply add/change/remove/reappear", async () => {
  const f = fixture();
  const left = f.server();
  const right = f.server();
  const [one, two] = await Promise.all([left(), right()]);
  assert.deepEqual(one, two);
  assert.deepEqual(f.reads, [null]);
  f.advance([job("a", "edited"), job("c")], { jobs: [job("c"), job("a", "edited")], removed: ["b"], companies: ["New"] });
  for (const snapshot of await Promise.all([left(), right(), f.server()()])) {
    assert.deepEqual(snapshot.jobs.map(row => [row.id, row.title]), [["a", "edited"], ["c", "c"]]);
    assert.deepEqual(snapshot.companies, ["New"]);
    assert.equal(snapshot.updatedAt, now + 600_000);
  }
  f.advance([job("a", "edited"), job("b"), job("c")], { jobs: [job("b")], removed: [] });
  assert.deepEqual((await left()).jobs.map(row => row.id), ["a", "b", "c"]);
  f.tick();
  assert.equal((await left()).updatedAt, now + 1_200_000);
  assert.deepEqual(f.reads, [null, 1, 2]);
});

test("an expired cursor and a cleared cache recover through a full checkpoint", async () => {
  const f = fixture();
  const warm = f.server();
  await warm();
  f.advance([job("c")], { reset: true, jobs: [], removed: [] });
  assert.deepEqual((await warm()).jobs.map(row => row.id), ["c"]);
  assert.deepEqual((await f.server()()).jobs.map(row => row.id), ["c"]);
  f.clear();
  assert.deepEqual((await f.server()()).jobs.map(row => row.id), ["c"]);
  assert.deepEqual(f.reads, [null, 1, null, null]);
});

test("a malformed delta or one erasing the feed never replaces a good version", async () => {
  const f = fixture();
  const load = f.server();
  await load();
  f.advance([], { jobs: [], removed: ["a", "b"] });
  await assert.rejects(load(), /empty/i);
  f.advance([job("c")], { jobs: [null as unknown as Candidate], removed: [] });
  await assert.rejects(load(), /invalid/i);
  assert.deepEqual(f.reads, [null, 1, 1], "failed updates never advance the cursor");
});

test("a missing migration shares the legacy feed and retries slowly", async () => {
  const f = fixture();
  f.missing();
  const left = f.server();
  assert.deepEqual((await left()).jobs.map(row => row.id), ["fallback"]);
  f.tick();
  await left();
  await f.server()();
  assert.equal(f.fallbacks(), 1);
  assert.deepEqual(f.reads, []);
});

test("posting payload is shared by generated_ms and a missing publication retains the prior payload", async () => {
  const cache = sharedCache();
  let time = now;
  let generation: number | null = now;
  const requests: number[] = [];
  const server = () => createPostingLoader({
    shared: cache.shared, now: () => time,
    generation: async () => generation,
    read: async version => { requests.push(version); return { version }; },
  });
  const firstServer = server();
  const secondServer = server();
  assert.deepEqual(await Promise.all([firstServer(), secondServer()]), [{ version: now }, { version: now }]);
  time += 300_000;
  assert.deepEqual(await firstServer(), { version: now });
  assert.deepEqual(requests, [now]);
  time += 300_000;
  generation = time;
  assert.deepEqual(await secondServer(), { version: time });
  assert.deepEqual(await firstServer(), { version: time });
  const good = time;
  time += 300_000;
  generation = null;
  assert.deepEqual(await firstServer(), { version: good });
  assert.deepEqual(requests, [now, good]);
});

test("a cold server can serve the last shared checkpoint during an outage", async () => {
  const cache = sharedCache();
  let time = now;
  let unavailable = false;
  let fullReads = 0;
  const server = () => createFeedLoader({
    now: () => time, shared: cache.shared,
    head: async () => {
      if (unavailable) throw new Error("metadata unavailable");
      return { version: 1, updatedAt: now };
    },
    read: async since => {
      assert.equal(since, null);
      fullReads++;
      if (unavailable) throw new Error("checkpoint unavailable");
      return { version: 1, updatedAt: now, jobs: [job("a")], removed: [], companies: [] };
    },
    fallback: async () => { throw new Error("unexpected legacy fallback"); },
  });
  const good = await server()();
  time += 300_000;
  unavailable = true;
  assert.deepEqual(await server()(), good);
  assert.equal(fullReads, 1);
});
