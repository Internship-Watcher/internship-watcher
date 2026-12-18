import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicFeedCache, publicFeed } from "./public-feed.ts";

test("deduplicates concurrent loads and expires after the freshness window", async () => {
  let now = 10_000;
  let calls = 0;
  let release: ((value: { jobs: []; companies: string[] }) => void) | undefined;
  const cache = createPublicFeedCache(() => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  }, () => now);

  const first = cache();
  const second = cache();
  assert.equal(calls, 1);
  release!({ jobs: [], companies: ["Initial"] });
  assert.deepEqual(await first, { jobs: [], companies: ["Initial"] });
  assert.deepEqual(await second, { jobs: [], companies: ["Initial"] });

  now += 59_999;
  assert.deepEqual(await cache(), { jobs: [], companies: ["Initial"] });
  assert.equal(calls, 1);
  now++;
  assert.deepEqual(await cache(), { jobs: [], companies: ["Initial"] });
  assert.equal(calls, 2, "stale data is returned while a refresh starts");
  release!({ jobs: [], companies: ["Refreshed"] });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(await cache(), { jobs: [], companies: ["Refreshed"] });
});

test("serves bounded stale data after refresh failures and applies retry cooldown", async () => {
  let now = 0;
  let calls = 0;
  const cache = createPublicFeedCache(async () => {
    calls++;
    if (calls === 1) return { jobs: [], companies: ["Cached"] };
    if (calls <= 3) throw new Error("fixture unavailable");
    return { jobs: [], companies: ["Recovered"] };
  }, () => now);

  assert.deepEqual(await cache(), { jobs: [], companies: ["Cached"] });
  now = 60_000;
  assert.deepEqual(await cache(), { jobs: [], companies: ["Cached"] });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 2);

  now = 300_001;
  assert.deepEqual(await cache(), { jobs: [], companies: ["Cached"] }, "last good data outlives the stale window");
  assert.equal(calls, 3);
  assert.deepEqual(await cache(), { jobs: [], companies: ["Cached"] });
  assert.equal(calls, 3, "a failed refresh is not retried during cooldown");

  now += 10_000;
  assert.deepEqual(await cache(), { jobs: [], companies: ["Recovered"] });
  assert.equal(calls, 4);
});

test("a cold start with no data still fails honestly", async () => {
  const cache = createPublicFeedCache(async () => { throw new Error("down"); }, () => 0);
  await assert.rejects(cache(), /down/);
});

test("publicFeed loads anonymous all-company jobs in ordered bounded pages", async () => {
  const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const previousKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const previousFetch = globalThis.fetch;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://public-feed.example.test";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "public-fixture-key";
  const requests: { url: URL; headers: Headers }[] = [];
  const rows = Array.from({ length: 1001 }, (_, index) => ({
    id: `job-${String(index).padStart(4, "0")}`, identity: `identity-${index}`,
    company: "Example Co", title: `Software Engineer Intern ${index}`, location: "Remote",
    url: `https://example.test/jobs/${index}`, source: "fixture", terms: ["Summer 2027"], category: "Engineering",
    first_seen: new Date(Date.now() - index * 1000).toISOString(),
  }));
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, headers: new Headers(init?.headers) });
    if (url.pathname.endsWith("/feed_jobs")) {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      // Simulate a job arriving between page reads and shifting the boundary.
      const data = offset ? [rows[offset - 1], ...rows.slice(offset)] : rows.slice(0, 1000);
      const total = rows.length;
      return Response.json(data, { headers: { "content-range": `${offset}-${offset + data.length - 1}/${total}` } });
    }
    if (url.pathname.endsWith("/default_top_companies")) {
      return Response.json([{ name: "Acme" }, { name: "acme" }, { name: "Other Co" }], {
        headers: { "content-range": "0-2/3" },
      });
    }
    return Response.json({ message: "unexpected public fixture request" }, { status: 404 });
  };

  try {
    const [snapshot, concurrent] = await Promise.all([publicFeed(), publicFeed()]);
    assert.equal(snapshot, concurrent, "concurrent callers share the same loaded snapshot");
    assert.equal(snapshot.jobs.length, 1001);
    assert.equal(snapshot.jobs[0].id, "job-0000");
    assert.equal(snapshot.jobs.at(-1)?.id, "job-1000");
    assert.deepEqual(snapshot.companies, ["Acme", "Other Co"]);

    const jobRequests = requests.filter(({ url }) => url.pathname.endsWith("/feed_jobs"));
    assert.equal(jobRequests.length, 2);
    assert.deepEqual(jobRequests.map(({ url }) => url.searchParams.get("offset") ?? "0"), ["0", "1000"]);
    assert.ok(jobRequests.every(({ url }) => url.searchParams.get("select") === "id,identity,company,title,location,url,source,terms,category,first_seen,last_seen,member_identities"));
    assert.ok(jobRequests.every(({ url }) => url.searchParams.has("last_seen")));
    assert.ok(jobRequests.every(({ url }) => url.searchParams.get("order") === "last_seen.desc,id.asc"));
    assert.ok(requests.every(({ url }) => !url.pathname.includes("user_jobs") && !url.pathname.includes("user_preferences")));
    assert.ok(requests.every(({ headers }) => !headers.has("authorization") || headers.get("authorization") === "Bearer public-fixture-key"));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = previousKey;
  }
});

test("keeps the last good feed after a long outage and ignores an empty refresh", async () => {
  let now = 0;
  let calls = 0;
  const cache = createPublicFeedCache(async () => {
    calls++;
    if (calls === 1) return { jobs: [{ id: "good" }] as never[], companies: ["Good"] };
    if (calls === 2) return { jobs: [], companies: [] };
    throw new Error("database timeout");
  }, () => now);
  const good = await cache();
  now = 60_000;
  assert.deepEqual(await cache(), good);
  await new Promise<void>(resolve => setImmediate(resolve));
  now = 600_000;
  assert.deepEqual(await cache(), good);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(await cache(), good);
});
