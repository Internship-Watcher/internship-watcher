import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const stub = "data:text/javascript," + encodeURIComponent(
  `export let reads = 0;
   const db = { from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: {} }) }) }) }) };
   export const createViewerClient = async () => ({ user: { id: 'user-b' }, error: null, db });
   export const publicFeed = async () => { reads++; return { jobs: [] }; };
   export const userCompanies = async () => [];`,
);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (["@/lib/supabase/server", "@/lib/public-feed", "@/lib/feed-server"].includes(specifier)) return next(stub, context);
    if (specifier.startsWith("@/")) return next(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, context);
    return next(specifier, context);
  },
});
const { GET } = await import("../app/api/alerts/preview/route.ts");
const fixtures = await import(stub);
hooks.deregister();

test("a switched account cannot read the other viewer's alert preview", async () => {
  const url = "https://example.test/api/alerts/preview";
  assert.equal((await GET(new Request(url + "?viewer=user-a"))).status, 409);
  assert.equal((await GET(new Request(url))).status, 409);
  assert.equal(fixtures.reads, 0);
  const own = await GET(new Request(url + "?viewer=user-b"));
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), { matches: 0, top: 0 });
});

test("settings sends the expected viewer when refreshing the preview", () => {
  const section = readFileSync(new URL("../components/settings/alerts-section.tsx", import.meta.url), "utf8");
  assert.match(section, /api\/alerts\/preview\?viewer=\$\{encodeURIComponent\(userId\)\}/);
});
