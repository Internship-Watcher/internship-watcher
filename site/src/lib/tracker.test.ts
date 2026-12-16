import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import { defaultQuery, saveTrackerEdit, trackerPage } from "./tracker.ts";
import { trackerCsv } from "./tracker-csv.ts";

function mockDb(fetch: typeof globalThis.fetch) {
  return createClient<Database>("https://tracker.invalid", "test", {
    global: { fetch }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

test("a status found only past the first 100 roles is selected before paging and exported across pages", async () => {
  const records = Array.from({ length: 250 }, (_, i) => ({
    job_id: `role-${i}`, status: i < 100 ? "saved" : "interviewing",
    jobs: { company: "Acme", title: `Role ${i}`, url: "https://example.org" },
    applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z",
  }));
  const requests: URLSearchParams[] = [];
  const db = mockDb(async input => {
    const params = new URL(String(input)).searchParams;
    requests.push(params);
    const matching = records.filter(row => `eq.${row.status}` === params.get("status"));
    const start = Number(params.get("offset"));
    const rows = matching.slice(start, start + Number(params.get("limit")));
    return Response.json(rows, { headers: { "Content-Range": `${start}-${start + rows.length - 1}/${matching.length}` } });
  });
  const csv = await trackerCsv((offset, limit) => trackerPage(db, "viewer", {
    filter: "interviewing", sort: "company", ascending: true,
  }, offset, limit));
  assert.equal(csv.split("\r\n").length, 151);
  assert.match(csv, /"Role 249"/);
  assert.doesNotMatch(csv, /"saved"/);
  assert.deepEqual(requests.map(params => params.get("offset")), ["0", "100"]);
  for (const params of requests) {
    assert.equal(params.get("user_id"), "eq.viewer");
    assert.equal(params.get("order"), "jobs(company).asc.nullslast,job_id.asc");
  }
});

test("default sort includes all statuses and breaks date ties by job ID", async () => {
  let order: string | null = null;
  const db = mockDb(async input => {
    const params = new URL(String(input)).searchParams;
    assert.equal(params.has("status"), false);
    order = params.get("order");
    return Response.json([], { headers: { "Content-Range": "*/0" } });
  });
  await trackerPage(db, "viewer", defaultQuery, 0, 100);
  assert.equal(order, "applied_at.desc.nullslast,job_id.asc");
});

test("stale status and note writes require the precise version and never retry unconditionally", async () => {
  const row = { jobId: "role-1", updatedAt: "2026-12-12T05:00:00.123456+00:00" };
  const requests: URLSearchParams[] = [];
  const db = mockDb(async (input, init) => {
    if (init?.method === "PATCH") requests.push(new URL(String(input)).searchParams);
    return Response.json([]);
  });
  assert.equal(await saveTrackerEdit(db, "viewer", row, { notes: "draft" }), null);
  assert.equal(await saveTrackerEdit(db, "viewer", row, { status: "offer" }), null);
  assert.equal(requests.length, 2);
  for (const params of requests) {
    assert.equal(params.get("user_id"), "eq.viewer");
    assert.equal(params.get("job_id"), "eq.role-1");
    assert.equal(params.get("updated_at"), `eq.${row.updatedAt}`);
    assert.match(params.get("select")!, /updated_at/);
  }
});

test("tracker rows report whether the posting closed and the posting filter is applied in the query", async () => {
  const requests: URLSearchParams[] = [];
  const db = mockDb(async input => {
    const params = new URL(String(input)).searchParams;
    requests.push(params);
    return Response.json([
      { job_id: "a", status: "saved", jobs: { company: "Acme", title: "Open", url: "https://e.org", closed_at: null },
        applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z" },
      { job_id: "b", status: "saved", jobs: { company: "Acme", title: "Gone", url: "https://e.org", closed_at: "2026-12-10T00:00:00Z" },
        applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z" },
    ], { headers: { "Content-Range": "0-1/2" } });
  });
  const result = await trackerPage(db, "viewer", defaultQuery, 0, 100);
  assert.match(requests[0].get("select")!, /closed_at/);
  assert.deepEqual(result.rows.map(row => row.postingClosed), [false, true]);
  assert.equal(requests[0].has("jobs.closed_at"), false);
  await trackerPage(db, "viewer", { ...defaultQuery, posting: "open" }, 0, 100);
  assert.equal(requests[1].get("jobs.closed_at"), "is.null");
  await trackerPage(db, "viewer", { ...defaultQuery, posting: "closed" }, 0, 100);
  assert.equal(requests[2].get("jobs.closed_at"), "not.is.null");
});
