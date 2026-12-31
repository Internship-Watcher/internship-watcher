import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { parseFilters, type FeedRow } from "./feed.ts";
import { roleId } from "./feed-groups.ts";
import type { Candidate } from "./recommendation-types.ts";
import type { Snapshot } from "./posting-index.ts";
import { normalizeQuery } from "./watch-store.ts";
import { moduleUrl, testHooks } from "./test-hooks.ts";

const feedModule = moduleUrl(
  "export const data = { jobs: [] }; export const publicFeed = async () => ({ jobs: data.jobs, companies: [] }); export const publicFeedLoadedAt = () => null;",
);
const clientModule = moduleUrl(`export const createClient = async () => ({
  auth: { getUser: async () => ({ data: { user: null }, error: null }) },
  from: () => ({ select: () => ({ filter: () => ({ data: [], error: null }) }) }),
});
export const createViewerClient = async () => ({ db: await createClient(), user: null, error: null });`);
// The real status and signal merging, fed from a local snapshot.
const indexModule = moduleUrl(`
  import { feedIndex } from ${JSON.stringify(new URL("./posting-index.ts", import.meta.url).href)};
  export const state = { snapshot: null };
  export const readFeedIndex = async now => feedIndex(state.snapshot, now);
`);
const hooks = testHooks({
  "@/lib/supabase/server": clientModule,
  "./public-feed": feedModule, "@/lib/public-feed": feedModule,
  "./posting-index": indexModule, "@/lib/posting-index": indexModule,
});
const feed = await import("../app/api/feed/route.ts");
const watch = await import("../app/api/feed/watch/route.ts");
const { data: snapshot } = await import(feedModule) as { data: { jobs: Candidate[] } };
const { state } = await import(indexModule) as { state: { snapshot: Snapshot | null } };
hooks.deregister();

const now = Date.now();
const ago = (ms: number) => new Date(now - ms).toISOString();
const job = (id: string, title: string, extra: Partial<Candidate> = {}): Candidate => ({
  id, title, company: "Acme", location: "Seattle, WA", identity: id, member_identities: [id],
  url: "https://example.test/" + id, source: "simplify", terms: [], category: null,
  first_seen: ago(3600_000), last_seen: ago(1000), ...extra,
});
const request = (url: string, body?: string) =>
  new Request("https://example.test" + url, body === undefined ? undefined : { method: "POST", body }) as NextRequest;
const postFeed = async (query: string) => {
  const response = await feed.POST(request("/api/feed" + query, JSON.stringify({ before: Date.now(), shown: ["0123456789abcdef"] })));
  assert.equal(response.status, 200);
  return ((await response.json()) as { rows: FeedRow[] }).rows.map(row => row.id).sort();
};
const watchIds = async (query: string) => {
  const response = await watch.GET(request("/api/feed/watch?" + query));
  assert.equal(response.status, 200);
  return ((await response.json()) as { hits: { id: string }[] }).hits.map(hit => hit.id).sort();
};

test("#7 an older closed status does not hide a job the pipeline has seen since", async () => {
  const reopened = job("simplify:reopened", "Software Engineering Intern Reopened");
  const closed = job("simplify:closed", "Software Engineering Intern Closed", { last_seen: ago(12 * 3600_000) });
  snapshot.jobs = [reopened, closed];
  const sixHoursOld = now - 6 * 3600_000;
  state.snapshot = {
    posting: { updated: now - 1000, checked: 2, total: 2, jobs: { [reopened.id]: { pay: "$25/hour" }, [closed.id]: { pay: "$25/hour" } } },
    simplify: { updated: sixHoursOld, closed: [reopened.id, closed.id], offers: [] },
    vanshb03: null,
  };
  assert.deepEqual(await postFeed(""), [reopened.id]);
  assert.deepEqual(await postFeed("?pay=1"), [reopened.id], "its posting details come back too");
  assert.deepEqual(await watchIds("since=1&pay=1"), [roleId(reopened)]);
  // A status observed after the last sighting still hides the job.
  state.snapshot.simplify!.updated = now - 500;
  assert.deepEqual(await postFeed(""), []);
});

test("#12 both public POST routes stop reading oversized bodies with 413", async () => {
  snapshot.jobs = [];
  state.snapshot = null;
  const padding = " ".repeat(1024 * 1024);
  const small = JSON.stringify({ before: Date.now(), shown: ["0123456789abcdef"] });
  assert.equal((await feed.POST(request("/api/feed", small + padding))).status, 413);
  assert.equal((await watch.POST(request("/api/feed/watch", '["ashby:acme:1"]' + padding))).status, 413);
});

test("#12 the largest batches the site sends stay under the limits", async () => {
  snapshot.jobs = [];
  state.snapshot = null;
  const shown = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(16, "0"));
  assert.equal((await feed.POST(request("/api/feed", JSON.stringify({ before: Date.now(), shown })))).status, 200);
  const ids = Array.from({ length: 500 }, (_, i) => `ashby:acme:${i}`.padEnd(512, "x"));
  assert.equal((await watch.POST(request("/api/feed/watch", JSON.stringify(ids)))).status, 200);
});

test("a repeated filter is read the same way by the server render, the APIs and browser history", async () => {
  const software = job("simplify:swe", "Software Engineering Intern");
  const data = job("simplify:data", "Data Science Intern");
  snapshot.jobs = [software, data];
  state.snapshot = null;
  const query = "?cat=SWE&cat=Data&level=bs&level=grad&loc=Seattle&loc=Boston";
  const server = parseFilters({ cat: ["SWE", "Data"], level: ["bs", "grad"], loc: ["Seattle", "Boston"] });
  // Categories take several values, so repeats are combined; other filters take the first.
  assert.deepEqual([server.cats, server.level, server.loc], [["SWE", "Data"], "bs", "Seattle"]);
  assert.deepEqual(parseFilters(new URLSearchParams(query)), server);
  assert.equal(normalizeQuery("/" + query), "/?cat=SWE%2CData&loc=Seattle");
  assert.deepEqual(await postFeed(query), [data.id, software.id].sort());
  assert.deepEqual(await watchIds(query.slice(1) + "&since=1"), [roleId(data), roleId(software)].sort());
});
