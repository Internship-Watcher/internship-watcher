import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import { defaultQuery, removeTrackedJob, saveTrackerEdit, TrackerDateError, trackerPage, trackerWithHistory } from "./tracker.ts";
import { trackerCsv } from "./tracker-csv.ts";

function mockDb(fetch: typeof globalThis.fetch) {
  return createClient<Database>("https://tracker.invalid", "test", {
    global: { fetch }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

test("a status found only past the first 100 roles is selected before paging and exported across pages", async () => {
  const records = Array.from({ length: 250 }, (_, i) => ({
    job_id: `role-${i}`, status: i < 100 ? "saved" : "interviewing",
    jobs: { identity: `role-${i}`, closed_at: null, company: "Acme", title: `Role ${i}`, url: "https://example.org" },
    applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z",
  }));
  const requests: URLSearchParams[] = [];
  const db = mockDb(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/jobs")) return Response.json([]);
    const params = url.searchParams;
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

test("default sort uses latest activity, includes all statuses and breaks ties by job ID", async () => {
  const orders: (string | null)[] = [];
  const db = mockDb(async input => {
    const params = new URL(String(input)).searchParams;
    assert.equal(params.has("status"), false);
    orders.push(params.get("order"));
    return Response.json([], { headers: { "Content-Range": "*/0" } });
  });
  await trackerPage(db, "viewer", defaultQuery, 0, 100);
  await trackerPage(db, "viewer", { ...defaultQuery, sort: "appliedAt" }, 0, 100);
  assert.deepEqual(orders, ["updated_at.desc.nullslast,job_id.asc", "applied_at.desc.nullslast,job_id.asc"]);
});

const removalRow = { jobId: "stored-copy", updatedAt: "2026-12-12T05:00:00.123456+00:00" };

for (const removed of [true, false]) {
  test(`removeTrackedJob passes the stored ID and exact version and returns ${removed}`, async () => {
    const requests: unknown[] = [];
    const db = mockDb(async (input, init) => {
      requests.push([new URL(String(input)).pathname, init?.method, JSON.parse(String(init?.body))]);
      return Response.json(removed);
    });
    assert.equal(await removeTrackedJob(db, "viewer", removalRow), removed);
    assert.deepEqual(requests, [["/rest/v1/rpc/remove_tracked_job", "POST", {
      p_viewer_id: "viewer", p_job_id: removalRow.jobId, p_updated_at: removalRow.updatedAt,
    }]]);
  });
}

test("removeTrackedJob throws RPC errors", async () => {
  const db = mockDb(async () => Response.json({ code: "42501", message: "Sign in" }, { status: 403 }));
  await assert.rejects(async () => removeTrackedJob(db, "viewer", removalRow), { code: "42501" });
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

test("saveTrackerEdit writes a real applied date at local noon and a follow-up as a date", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 29, 1) });
  const writes: unknown[] = [];
  const db = mockDb(async (_input, init) => {
    const write = JSON.parse(String(init?.body));
    writes.push(write);
    return Response.json([write]);
  });
  assert.deepEqual(await saveTrackerEdit(db, "viewer", removalRow, { appliedOn: "2026-12-29" }),
    { applied_at: new Date(2026, 11, 29, 12).toISOString() });
  await saveTrackerEdit(db, "viewer", removalRow, { appliedOn: "2000-02-29" });
  await saveTrackerEdit(db, "viewer", removalRow, { followUpOn: "2100-12-31" });
  assert.deepEqual(writes, [
    { applied_at: new Date(2026, 11, 29, 12).toISOString() },
    { applied_at: new Date(2000, 1, 29, 12).toISOString() },
    { follow_up_on: "2100-12-31" },
  ]);
});

test("saveTrackerEdit stores cleared dates as null", async () => {
  const writes: unknown[] = [];
  const db = mockDb(async (_input, init) => {
    writes.push(JSON.parse(String(init?.body)));
    return Response.json([]);
  });
  await saveTrackerEdit(db, "viewer", removalRow, { appliedOn: null });
  await saveTrackerEdit(db, "viewer", removalRow, { followUpOn: null });
  assert.deepEqual(writes, [{ applied_at: null }, { follow_up_on: null }]);
});

test("saveTrackerEdit rejects invalid dates before sending a request", async () => {
  let requests = 0;
  const db = mockDb(async () => { requests++; return Response.json([]); });
  for (const date of ["", "2024-2-29", "2024-02-29\n", "2023-02-29", "2100-02-29",
    "2024-04-31", "2024-00-10", "2024-13-01", "1999-12-31", "2101-01-01"]) {
    await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { appliedOn: date }), /valid applied date/);
    await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { followUpOn: date }), /valid follow-up date/);
  }
  assert.equal(requests, 0);
});

test("date validation errors can be told apart from save failures", async () => {
  const db = mockDb(async () => Response.json({ code: "42501", message: "Sign in" }, { status: 403 }));
  await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { followUpOn: "" }), TrackerDateError);
  await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { appliedOn: "2100-01-01" }), TrackerDateError);
  await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { followUpOn: null }),
    error => !(error instanceof TrackerDateError));
});

test("saveTrackerEdit rejects an applied date after the user's local today", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 29, 23) });
  let requests = 0;
  const db = mockDb(async () => { requests++; return Response.json([]); });
  await assert.rejects(saveTrackerEdit(db, "viewer", removalRow, { appliedOn: "2026-12-30" }), /future/);
  assert.equal(requests, 0);
});

test("stale date edits keep the exact version filter and never retry", async () => {
  const requests: { params: URLSearchParams; write: unknown }[] = [];
  const db = mockDb(async (input, init) => {
    assert.equal(init?.method, "PATCH");
    requests.push({ params: new URL(String(input)).searchParams, write: JSON.parse(String(init?.body)) });
    return Response.json([]);
  });
  assert.equal(await saveTrackerEdit(db, "viewer", removalRow, { appliedOn: "2000-01-01" }), null);
  assert.equal(await saveTrackerEdit(db, "viewer", removalRow, { followUpOn: null }), null);
  assert.deepEqual(requests.map(request => request.write), [
    { applied_at: new Date(2000, 0, 1, 12).toISOString() }, { follow_up_on: null },
  ]);
  for (const { params } of requests) {
    assert.equal(params.get("user_id"), "eq.viewer");
    assert.equal(params.get("job_id"), `eq.${removalRow.jobId}`);
    assert.equal(params.get("updated_at"), `eq.${removalRow.updatedAt}`);
  }
});

test("identity-wide posting status drives badges, filters, counts and pages", async () => {
  const records = [
    { id: "feed", identity: "shared", closed_at: "2026-12-10", title: "Shared" },
    { id: "closed", identity: "gone", closed_at: "2026-12-10", title: "Gone" },
    { id: "open", identity: "open", closed_at: null, title: "Open" },
  ];
  const seen = { source: "simplify", url: "https://e.org", first_seen: "2026-12-01", last_seen: "2026-12-10" };
  const copies = [
    { ...seen, id: "feed", identity: "shared", closed_at: "2026-12-10" },
    { ...seen, id: "board", identity: "shared", closed_at: null },
    { ...seen, id: "closed", identity: "gone", closed_at: "2026-12-10" },
    { ...seen, id: "other", identity: "gone", closed_at: "2026-12-11" },
    { ...seen, id: "open", identity: "open", closed_at: null },
  ];
  const db = mockDb(async input => {
    const url = new URL(String(input));
    const params = url.searchParams;
    if (url.pathname.endsWith("/jobs")) {
      // Closed copies matter too: a closed board posting closes the role.
      assert.equal(params.has("closed_at"), false);
      return Response.json(copies);
    }
    assert.equal(params.has("jobs.closed_at"), false);
    const start = Number(params.get("offset"));
    const page = records.slice(start, start + Number(params.get("limit")));
    const rows = page.map(job => ({ job_id: job.id, status: "saved", jobs: { ...job, company: "Acme", url: "https://e.org" },
      applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z" }));
    return Response.json(rows, { headers: { "Content-Range": `${start}-${start + rows.length - 1}/${records.length}` } });
  });
  const all = await trackerPage(db, "viewer", defaultQuery, 0, 100);
  assert.deepEqual(all.rows.map(row => row.postingClosed), [false, true, false]);
  const open = await trackerPage(db, "viewer", { ...defaultQuery, posting: "open" }, 1, 1);
  assert.equal(open.total, 2);
  assert.deepEqual(open.rows.map(row => row.jobId), ["open"]);
  const closed = await trackerPage(db, "viewer", { ...defaultQuery, posting: "closed" }, 0, 1);
  assert.equal(closed.total, 1);
  assert.deepEqual(closed.rows.map(row => row.jobId), ["closed"]);
});

test("a tracked closed copy is open while another copy with the same identity is open", async () => {
  const db = mockDb(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/jobs')) return Response.json([{ identity: 'shared', id: 'other', source: 'simplify', url: 'https://e.org', first_seen: '2026-12-01', last_seen: '2026-12-10', closed_at: null }]);
    return Response.json([{ job_id: 'feed', status: 'saved', jobs: { identity: 'shared', company: 'Acme', title: 'Role', url: 'https://e.org', closed_at: '2026-12-10T00:00:00Z' }, applied_at: null, follow_up_on: null, notes: null, updated_at: '2026-12-01T00:00:00Z' }], { headers: { 'Content-Range': '0-0/1' } });
  });
  const result = await trackerPage(db, 'viewer', defaultQuery, 0, 100);
  assert.equal(result.rows[0].postingClosed, false);
});

test("a closed board copy closes the role even while an aggregate feed still lists it", async () => {
  const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`;
  const copy = (identity: string, id: string, source: string, lastSeen: number, closed: number | null, firstSeen = 1) =>
    ({ identity, id, source, url: `https://e.org/${id}`, first_seen: at(firstSeen), last_seen: at(lastSeen),
      closed_at: closed === null ? null : at(closed) });
  const copies = [
    // The board closed its posting; the aggregator still lists it.
    copy("gone", "simplify:gone", "simplify", 20, null), copy("gone", "greenhouse:acme:gone", "greenhouse", 9, 10),
    // A moved job: a newer open board copy replaces the closed one, and the feed shows it.
    copy("moved", "simplify:moved", "simplify", 20, null, 1), copy("moved", "workday:acme:old", "workday", 9, 10),
    copy("moved", "workday:acme:new", "workday", 20, null, 11),
    // The tracked copy closed, so link to the copy the feed still shows.
    copy("copy", "vanshb03:copy", "vanshb03", 9, 10), copy("copy", "simplify:copy", "simplify", 20, null),
  ];
  const tracked = ["simplify:gone", "simplify:moved", "vanshb03:copy"].map(id => {
    const job = copies.find(item => item.id === id)!;
    return { job_id: id, status: "saved", jobs: { ...job, company: "Acme", title: "Role" },
      applied_at: null, follow_up_on: null, notes: null, updated_at: at(1) };
  });
  const db = mockDb(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/jobs")) {
      const openOnly = url.searchParams.get("closed_at") === "is.null";
      return Response.json(copies.filter(item => !openOnly || item.closed_at === null));
    }
    return Response.json(tracked, { headers: { "Content-Range": `0-2/${tracked.length}` } });
  });
  const { rows } = await trackerPage(db, "viewer", defaultQuery, 0, 100);
  assert.deepEqual(rows.map(row => [row.jobId, row.postingClosed, row.url]), [
    ["simplify:gone", true, "https://e.org/simplify:gone"],
    ["simplify:moved", false, "https://e.org/workday:acme:new"],
    ["vanshb03:copy", false, "https://e.org/simplify:copy"],
  ]);
  const open = await trackerPage(db, "viewer", { ...defaultQuery, posting: "open" }, 0, 100);
  assert.deepEqual(open.rows.map(row => row.jobId), ["simplify:moved", "vanshb03:copy"]);
});

test("posting filters count matches beyond the first tracker batch", async () => {
  const records = Array.from({ length: 205 }, (_, i) => ({
    job_id: `role-${i}`, status: "saved", jobs: { identity: `id-${i}`, closed_at: i < 100 ? "2026-12-10" : null,
      company: "Acme", title: `Role ${i}`, url: "https://e.org" },
    applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z",
  }));
  const db = mockDb(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/jobs")) return Response.json([]);
    const start = Number(url.searchParams.get("offset"));
    const rows = records.slice(start, start + Number(url.searchParams.get("limit")));
    return Response.json(rows, { headers: { "Content-Range": `${start}-${start + rows.length - 1}/${records.length}` } });
  });
  const page = await trackerPage(db, "viewer", { ...defaultQuery, posting: "open" }, 100, 10);
  assert.equal(page.total, 105);
  assert.deepEqual(page.rows.map(row => row.jobId), records.slice(200).map(row => row.job_id));
});

test("history for a full page of roles is complete even beyond 500 events", async () => {
  const records = Array.from({ length: 100 }, (_, i) => ({
    job_id: `role-${i}`, status: "applied",
    jobs: { identity: `role-${i}`, closed_at: null, company: "Acme", title: `Role ${i}`, url: "https://example.org" },
    applied_at: null, follow_up_on: null, notes: null, updated_at: "2026-12-01T00:00:00Z",
  }));
  // Six status events per role; many share a timestamp, so paging needs a tie-breaker on id.
  const stages = ["saved", "applied", "interviewing", "offer", "rejected", "withdrawn"];
  const events = records.flatMap((row, i) => stages.map((status, n) => ({
    id: i * 6 + n + 1, job_id: row.job_id, status, at: `2026-12-01T00:00:0${n}Z`,
  })));
  const eventRequests: URLSearchParams[] = [];
  const db = mockDb(async input => {
    const url = new URL(String(input));
    const params = url.searchParams;
    if (url.pathname.endsWith("/user_jobs")) {
      return Response.json(records, { headers: { "Content-Range": `0-99/${records.length}` } });
    }
    if (url.pathname.endsWith("/jobs")) return Response.json([]);
    eventRequests.push(params);
    const wanted = new Set(params.get("job_id")!.slice(4, -1).split(",").map(id => id.replace(/^"|"$/g, "")));
    const tieBreak = params.get("order")?.includes("id.desc");
    const matching = events.filter(event => wanted.has(event.job_id)).sort((a, b) =>
      b.at.localeCompare(a.at) || (tieBreak ? b.id - a.id : (a.id * 7919) % 13 - (b.id * 7919) % 13));
    const start = Number(params.get("offset") ?? 0);
    const limit = Math.min(Number(params.get("limit") ?? 1000), 1000);
    return Response.json(matching.slice(start, start + limit));
  });
  const { rows } = await trackerWithHistory(db, "viewer", defaultQuery);
  assert.equal(rows.length, 100);
  assert.deepEqual(rows.filter(row => row.events.length !== 6).map(row => row.jobId), []);
  for (const row of rows) assert.equal(new Set(row.events.map(event => event.status)).size, 6);
  assert.ok(eventRequests.length > 1, "pages through the events");
  for (const params of eventRequests) assert.match(params.get("order") ?? "", /^at\.desc,id\.desc$/);
});

test("saveTrackerEdit stores a cleared note as null", async () => {
  let written: unknown;
  const chain = { eq: () => chain, select: () => chain, maybeSingle: async () => ({ data: { notes: null }, error: null }) };
  const db = { from: () => ({ update: (values: unknown) => { written = values; return chain; } }) };
  await saveTrackerEdit(db as never, "u", { jobId: "j", updatedAt: "t" }, { notes: "   " });
  assert.deepEqual(written, { notes: null });
});

test("a saved new grad posting keeps its own link and open status when an internship closes", async () => {
  const id = "new_grad:greenhouse:acme:123", first = "2026-12-01T00:00:00Z";
  const posting = { id, identity: "greenhouse:123", company: "Acme", title: "Software Engineer",
    source: "greenhouse", url: "https://example.test/new-grad", first_seen: first, last_seen: first, closed_at: null };
  const db = mockDb(async input => {
    if (new URL(String(input)).pathname.endsWith("/jobs")) return Response.json([
      { ...posting, id: "greenhouse:acme:123", url: "https://example.test/intern", closed_at: first },
      posting,
    ]);
    return Response.json([{ job_id: id, status: "saved", jobs: posting,
      applied_at: null, follow_up_on: null, updated_at: first, notes: null }],
    { headers: { "Content-Range": "0-0/1" } });
  });
  const { rows, total } = await trackerPage(db, "viewer", { ...defaultQuery, posting: "open" }, 0, 100);
  assert.equal(total, 1);
  assert.deepEqual(rows.map(({ jobId, title, status, postingClosed, url }) => [jobId, title, status, postingClosed, url]),
    [[id, posting.title, "saved", false, posting.url]]);
});
