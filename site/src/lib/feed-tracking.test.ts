import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";
import { fetchTracking, writeTracking } from "./feed-tracking.ts";

function mockDatabase(rows: unknown[], status = 200) {
  const requests: URL[] = [];
  const options: RequestInit[] = [];
  const db = createClient<Database>("https://example.test", "placeholder", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      options.push(init ?? {});
      requests.push(new URL(String(input)));
      return Response.json(status === 200 ? rows : { message: "test failure" }, { status });
    } },
  });
  return { db, requests, options };
}

const identity = 'url:https://example.test/roles(a,b)?q="summer"&city=Austin';
const saved = { job_id: "aggregate:123", status: "saved", jobs: { identity } };

test("a preferred source change keeps the original tracker ID and status", async () => {
  const { db, requests } = mockDatabase([saved]);
  const { tracked, error } = await fetchTracking(db, "viewer", [identity, identity, "distinct-role"]);
  assert.equal(error, null);
  assert.deepEqual(tracked.get(identity), { jobId: saved.job_id, status: "saved" });
  assert.equal(tracked.has("distinct-role"), false);
  assert.equal(requests.length, 1);
  const params = requests[0].searchParams;
  assert.equal(params.get("user_id"), "eq.viewer");
  assert.equal(params.get("select"), "job_id,status,jobs!inner(identity)");
  assert.equal(params.get("jobs.identity"), `in.(${JSON.stringify(identity)},"distinct-role")`);
});

test("existing duplicate histories are flagged regardless of source order", async () => {
  const applied = { ...saved, job_id: "direct:123", status: "applied" };
  for (const rows of [[saved, applied], [applied, saved]]) {
    const { db } = mockDatabase(rows);
    assert.equal((await fetchTracking(db, "viewer", [identity])).tracked.get(identity), "multiple");
  }
});

test("signed-out and empty pages make no private requests", async () => {
  const { db, requests } = mockDatabase([]);
  await fetchTracking(db, null, [identity]);
  await fetchTracking(db, "viewer", []);
  assert.equal(requests.length, 0);
});

test("long URL identities split across requests and errors are surfaced", async () => {
  const { db, requests } = mockDatabase([]);
  await fetchTracking(db, "viewer", Array.from({ length: 50 }, (_, i) => identity + "x".repeat(200) + i));
  assert.ok(requests.length > 1);
  assert.ok(requests.every(url => url.href.length < 6000));
  const failed = await fetchTracking(mockDatabase([], 403).db, "viewer", [identity]);
  assert.equal(failed.error?.message, "test failure");
});

test("apply and remove target the old saved record and reject stale writes", async () => {
  for (const next of ["applied", null] as const) {
    const { db, requests, options } = mockDatabase([], 406);
    const { error } = await writeTracking(db, "viewer", saved.job_id, true, next);
    assert.ok(error);
    assert.equal(options[0].method, next ? "PATCH" : "DELETE");
    const params = requests[0].searchParams;
    assert.equal(params.get("job_id"), "eq." + saved.job_id);
    assert.equal(params.get("user_id"), "eq.viewer");
    assert.equal(params.get("status"), "eq.saved");
  }
});

test("new applications never use a merge that can overwrite later stages", async () => {
  const { db, options } = mockDatabase([], 409);
  const { error } = await writeTracking(db, "viewer", "direct:123", false, "applied");
  assert.ok(error);
  assert.equal(options[0].method, "POST");
  assert.doesNotMatch(new Headers(options[0].headers).get("prefer") ?? "", /merge-duplicates/);
});
