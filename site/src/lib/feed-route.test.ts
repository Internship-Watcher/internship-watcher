import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { DEFAULT_FILTERS, type FeedRow } from "./feed.ts";
import { roleId } from "./feed-groups.ts";
import { selectFeed } from "./feed-selection.ts";
import type { Candidate } from "./recommendation-types.ts";

const snapshotModule = "data:text/javascript," + encodeURIComponent(
  "export const jobs = []; export const publicFeed = async () => ({ jobs, companies: [] }); export const publicFeedLoadedAt = () => null;",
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
const { POST } = await import("../app/api/feed/route.ts");
const { POST: resolveWatchIds } = await import("../app/api/feed/watch/route.ts");
const { jobs } = await import(snapshotModule) as { jobs: Candidate[] };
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
