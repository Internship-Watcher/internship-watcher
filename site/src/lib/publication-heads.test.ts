import assert from "node:assert/strict";
import { test } from "node:test";

test("a server reads the published versions once per five minutes, and retries a failure", async t => {
  Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.co", NEXT_PUBLIC_SUPABASE_ANON_KEY: "key", POSTING_INDEX_SOURCE: "supabase" });
  const { readPublicationHeads } = await import("./publication-heads.ts");
  let version = 0, down = true;
  const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (down) return Response.json({ message: "down" }, { status: 400 });
    return Response.json(String(input).includes("feed_change_head") ? { version, updatedAt: 1 }
      : { published: 1, fullPublished: 1, snapshot: 2, signals: 3 });
  });
  const at = 1_000 * 5 * 60_000;
  await assert.rejects(readPublicationHeads(at));
  down = false;
  version = 1;
  const before = fetch.mock.callCount();
  await Promise.all([readPublicationHeads(at), readPublicationHeads(at + 1)]);
  version = 2;
  assert.equal((await readPublicationHeads(at + 299_999))[0]?.version, 1);
  assert.equal(fetch.mock.callCount() - before, 2, "one read of each version");
  assert.equal((await readPublicationHeads(at + 300_000))[0]?.version, 2);
});
