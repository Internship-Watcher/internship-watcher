import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { DEFAULT_FILTERS, type FeedRow } from "./feed.ts";
import { roleId } from "./feed-groups.ts";
import { selectFeed } from "./feed-selection.ts";
import type { Candidate } from "./recommendation-types.ts";

const snapshotModule = "data:text/javascript," + encodeURIComponent(
  `export let jobs = []; export const setJobs = (next) => { jobs = next; };
   export const publicFeed = async () => ({ jobs, companies: ["Acme"] }); export const publicFeedLoadedAt = () => null;`,
);
const clientModule = "data:text/javascript," + encodeURIComponent(
  `export const historical = [];
   export const createClient = async () => ({
     auth: { getUser: async () => ({ data: { user: null }, error: null }) },
     from: () => ({ select: () => ({ filter: (_column, _operator, value) => {
       const ids = JSON.parse("[" + value.slice(1, -1) + "]");
       return { data: historical.filter(row => ids.includes(row.id)), error: null };
     } }) }),
   });
   export const createViewerClient = async () => ({ db: await createClient(), user: null, error: null });`,
);
const indexModule = "data:text/javascript," + encodeURIComponent(
  "export const readFeedIndex = async () => ({ index: null, closed: [] });",
);

// Load the real route and pagination with local fixtures for external data.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/publication-heads") {
      return next("data:text/javascript,export const readPublicationHeads = async () => [null, null];", context);
    }
    if (specifier === "@/lib/supabase/server") return next(clientModule, context);
    if (specifier === "./public-feed" || specifier === "@/lib/public-feed") return next(snapshotModule, context);
    if (specifier === "./posting-index" || specifier === "@/lib/posting-index") return next(indexModule, context);
    if (specifier.startsWith("@/")) return next(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, context);
    if (specifier.startsWith("./") && !specifier.endsWith(".ts") && context.parentURL?.includes("/src/lib/")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { GET, POST } = await import("../app/api/feed/route.ts");
const { GET: checkWatch, POST: resolveWatchIds } = await import("../app/api/feed/watch/route.ts");
const { jobs, setJobs } = await import(snapshotModule) as { jobs: Candidate[]; setJobs: (jobs: Candidate[]) => void };
const { historical } = await import(clientModule) as { historical: Pick<Candidate, "id" | "company" | "title">[] };
hooks.deregister();

const before = Date.now();
const timestamp = new Date(before - 1000).toISOString();
const post = (body: string) => POST(new Request("https://example.test/api/feed", { method: "POST", body }) as NextRequest);

test("every offered POST page loads past 10,050 roles without duplicates or omissions", async () => {
  for (let i = 0; i < 10_151; i++) {
    const id = "ashby:acme:" + String(i).padStart(5, "0") + "x".repeat(520);
    jobs.push({
      id, title: "Software Engineering Intern " + i, company: "Acme", location: "Seattle, WA",
      identity: id, member_identities: [id], url: "https://example.test/" + i, source: "ashby", terms: [],
      category: null, first_seen: timestamp, last_seen: timestamp,
    });
  }
  const expected = selectFeed(jobs, DEFAULT_FILTERS, { now: before, lastVisit: null, topCompanies: [] }).jobs.map(job => job.roleId);
  const loaded = expected.slice(0, 10_000);
  let cursor: unknown;
  for (let page = 0; page < 5; page++) {
    const response = await post(JSON.stringify(cursor ? { before, cursor } : { before, shown: loaded }));
    assert.equal(response.status, 200, `continuation after ${loaded.length} roles`);
    const result = await response.json() as { rows: FeedRow[]; hasMore: boolean; cursor?: unknown };
    loaded.push(...result.rows.map(row => row.roleId));
    if (!result.hasMore) break;
    cursor = result.cursor;
  }
  assert.deepEqual(loaded, expected);
});

test("POST rejects non-positive, fractional and unsafe before timestamps", async () => {
  const shown = '["0123456789abcdef"]';
  for (const value of ["1e999", "9007199254740992", "1.5", "0", "-1", '"1"', "null"]) {
    const response = await post(`{"before":${value},"shown":${shown}}`);
    assert.equal(response.status, 400, `before = ${value}`);
  }
  assert.equal((await post(`{"before":1,"shown":${shown}}`)).status, 200);
});

test("watch migration resolves an old opening missing from the current snapshot", async () => {
  const currentRole = { company: "Acme", title: "Software Engineering Intern" };
  const id = "vanshb03:old";
  historical.push({ id, ...currentRole, title: currentRole.title + " Job Details / Careers" });
  const response = await resolveWatchIds(new Request("https://example.test/api/feed/watch", {
    method: "POST", body: JSON.stringify(["ashby:acme:unknown", id]),
  }) as NextRequest);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [[id, roleId(currentRole)]]);
});

const stamp = (hours: number) => new Date(before - hours * 3_600_000).toISOString();
function feedJob(id: string, title: string, hours: number, kind?: Candidate["kind"]): Candidate {
  return { id, identity: id, member_identities: [id], company: "Acme", title,
    location: "Seattle, WA", source: "greenhouse", url: "https://example.test/role",
    category: null, terms: [], first_seen: stamp(hours), last_seen: stamp(hours), kind };
}

const get = (query: string, cookies: Record<string, string> = {}) => GET(Object.assign(
  new Request("https://example.test/api/feed?" + query),
  { cookies: { get: (name: string) => cookies[name] ? { value: cookies[name] } : undefined } },
) as NextRequest);

test("New grad data turns the available tab into an empty result under a narrow filter", async () => {
  const intern = feedJob("intern", "Software Intern", 0.5);
  const grad = feedJob("graduate", "Software Engineer", 3, "new_grad");
  setJobs([intern]);
  const beforeGrad = await (await get("level=new")).json();
  assert.equal(beforeGrad.counts.new, null);
  setJobs([intern, grad]);
  const wide = await (await get("level=new&term=Fall+2027&listed=1")).json();
  assert.deepEqual(wide.rows.map((row: FeedRow) => row.id), [grad.id]);
  assert.equal(wide.counts.new, 1);
  assert.equal(wide.rows[0].moreCount, 0);
  const narrow = await (await get("level=new&posted=1h")).json();
  assert.equal(narrow.counts.new, 0);
  assert.deepEqual(narrow.rows, []);
  assert.deepEqual(narrow.alternatives, [{ href: "/?level=new&posted=24h", label: "Search the last 24 hours", count: 1 }]);
});

test("watch requests match only the selected kind", async () => {
  const intern = feedJob("intern", "Software Engineer", 2);
  const grad = feedJob("graduate", "Software Engineer", 1, "new_grad");
  setJobs([intern, grad]);
  const url = "https://example.test/api/feed/watch?since=" + (before - 3 * 3_600_000);
  const hits = async (query: string) => {
    const response = await checkWatch(new Request(url + query) as NextRequest);
    assert.equal(response.status, 200);
    return (await response.json()).hits.map((hit: { id: string }) => hit.id);
  };
  assert.deepEqual(await hits(""), [roleId(intern)]);
  assert.deepEqual(await hits("&level=new&term=Fall+2027"), [roleId(grad)]);
});

test("a New grad visit does not reset the internship divider", async () => {
  const intern = feedJob("intern", "Software Intern", 1);
  const grad = feedJob("graduate", "Software Engineer", 1, "new_grad");
  setJobs([intern, grad]);
  const cookies = {
    intrn_lv_s: String(Date.parse(stamp(2))),
    intrn_lv_new_s: String(Date.parse(stamp(0.5))),
  };
  const internships = await (await get("", cookies)).json();
  const graduateJobs = await (await get("level=new", cookies)).json();
  assert.equal(internships.counts.newSince, 1);
  assert.equal(graduateJobs.counts.newSince, 0);
});
