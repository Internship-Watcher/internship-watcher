import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";
import { fetchTracking, writeTracking } from "./feed-tracking.ts";

function mockDatabase(rows: unknown, status = 200) {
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

const groups = (ids: string[]) => ids.map(identity => ({ identity, member_identities: [identity] }));

const identity = 'url:https://example.test/roles(a,b)?q="summer"&city=Austin';
const saved = { job_id: "aggregate:123", status: "saved", updated_at: "2026-12-18T10:00:00.000000+00:00", jobs: { identity } };

test("a preferred source change keeps the original tracker ID and status", async () => {
  const { db, requests } = mockDatabase([saved]);
  const { tracked, error } = await fetchTracking(db, "viewer", groups([identity, identity, "distinct-role"]));
  assert.equal(error, null);
  assert.deepEqual(tracked.get(identity), { jobId: saved.job_id, status: "saved", updatedAt: saved.updated_at });
  assert.equal(tracked.has("distinct-role"), false);
  assert.equal(requests.length, 1);
  const params = requests[0].searchParams;
  assert.equal(params.get("user_id"), "eq.viewer");
  assert.equal(params.get("select"), "job_id,status,updated_at,jobs!inner(identity)");
  assert.equal(params.get("jobs.identity"), `in.(${JSON.stringify(identity)},"distinct-role")`);
});

test("existing duplicate histories are flagged regardless of source order", async () => {
  const applied = { ...saved, job_id: "direct:123", status: "applied" };
  for (const rows of [[saved, applied], [applied, saved]]) {
    const { db } = mockDatabase(rows);
    assert.equal((await fetchTracking(db, "viewer", groups([identity]))).tracked.get(identity), "multiple");
  }
});

test("signed-out and empty pages make no private requests", async () => {
  const { db, requests } = mockDatabase([]);
  await fetchTracking(db, null, groups([identity]));
  await fetchTracking(db, "viewer", []);
  assert.equal(requests.length, 0);
});

test("long URL identities split across requests and errors are surfaced", async () => {
  const { db, requests } = mockDatabase([]);
  await fetchTracking(db, "viewer", groups(Array.from({ length: 50 }, (_, i) => identity + "x".repeat(200) + i)));
  assert.ok(requests.length > 1);
  assert.ok(requests.every(url => url.href.length < 6000));
  const failed = await fetchTracking(mockDatabase([], 403).db, "viewer", groups([identity]));
  assert.equal(failed.error?.message, "test failure");
});

test("apply and remove target the old saved record and reject stale writes", async () => {
  for (const next of ["applied", null] as const) {
    const { db, requests, options } = mockDatabase([], 406);
    const { error } = await writeTracking(db, "viewer", saved.job_id, true, next, saved.updated_at);
    assert.ok(error);
    assert.equal(options[0].method, next ? "PATCH" : "DELETE");
    const params = requests[0].searchParams;
    assert.equal(params.get("job_id"), "eq." + saved.job_id);
    assert.equal(params.get("user_id"), "eq.viewer");
    assert.equal(params.get("status"), "eq.saved");
    if (!next) {
      assert.equal(params.get("updated_at"), "eq." + saved.updated_at);
      for (const column of ["notes", "applied_at", "follow_up_on"]) assert.equal(params.get(column), "is.null");
    }
  }
});

test("new saves and applications bind the write to the viewer and return the stored tracker row", async () => {
  for (const status of ["saved", "applied"] as const) {
    const record = { job_id: saved.job_id, updated_at: saved.updated_at, status: status === "saved" ? "applied" : "saved" };
    const { db, requests, options } = mockDatabase(record);
    const { data, error } = await writeTracking(db, "viewer", "direct:123", false, status);
    assert.equal(error, null);
    assert.deepEqual(data, record);
    assert.equal(requests[0].pathname, "/rest/v1/rpc/save_job_for_viewer");
    assert.equal(requests[0].searchParams.get("select"), "job_id,updated_at,status");
    assert.equal(options[0].method, "POST");
    assert.deepEqual(JSON.parse(String(options[0].body)), {
      p_job_id: "direct:123", p_status: status, p_viewer_id: "viewer",
    });
  }
});

test("a rejected tracker RPC is surfaced to the caller", async () => {
  const { db, requests } = mockDatabase([], 403);
  const { data, error } = await writeTracking(db, "viewer", "direct:123", false, "saved");
  assert.equal(requests[0].pathname, "/rest/v1/rpc/save_job_for_viewer");
  assert.equal(data, null);
  assert.equal(error?.message, "test failure");
});

test("an unmigrated database cannot fall back to an account-blind save", async () => {
  const requests: string[] = [];
  const db = createClient<Database>("https://example.test", "placeholder", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path.endsWith("/save_job")) return Response.json(saved);
      return Response.json({ code: "PGRST202", message: "Function missing" }, { status: 404 });
    } },
  });
  const { data, error } = await writeTracking(db, "viewer", "direct:123", false, "saved");
  assert.equal(data, null);
  assert.equal(error?.code, "PGRST202");
  assert.deepEqual(requests, ["/rest/v1/rpc/save_job_for_viewer"]);
});

// A minimal in-memory PostgREST: applies eq./is. filters to one table, so a test can
// change the row between what the UI saw and what the write hits.
function statefulDatabase(initial: Record<string, unknown>[]) {
  const rows = [...initial];
  const db = createClient<Database>("https://example.test", "placeholder", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      const matches = (row: Record<string, unknown>) => [...url.searchParams].every(([key, value]) => {
        if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
        if (value === "is.null") return row[key] === null;
        return true;
      });
      const hit = rows.filter(matches);
      const single = new Headers(init?.headers).get("accept")?.includes("vnd.pgrst.object");
      if (init?.method === "DELETE") for (const row of hit) rows.splice(rows.indexOf(row), 1);
      if (single && hit.length !== 1) return Response.json({ message: "no single row" }, { status: 406 });
      return Response.json(single ? hit[0] : hit.map(({ job_id }) => ({ job_id })));
    } },
  });
  return { db, rows };
}

test("unsaving from a stale tab never deletes notes added in the tracker", async () => {
  const seen = "2026-12-18T10:00:00.000000+00:00";
  const row = { user_id: "viewer", job_id: saved.job_id, status: "saved", notes: null, applied_at: null, follow_up_on: null, updated_at: seen };
  const { db, rows } = statefulDatabase([row]);
  rows[0] = { ...row, notes: "Recruiter call Tuesday", updated_at: "2026-12-18T10:05:00.000000+00:00" };
  const { error } = await writeTracking(db, "viewer", saved.job_id, true, null, seen);
  assert.ok(error, "refuses to delete");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].notes, "Recruiter call Tuesday");
});

test("unsaving a row that still has the seen version and no notes removes it", async () => {
  const seen = "2026-12-18T10:00:00.000000+00:00";
  const { db, rows } = statefulDatabase([{ user_id: "viewer", job_id: saved.job_id, status: "saved", notes: null, applied_at: null, follow_up_on: null, updated_at: seen }]);
  const { error } = await writeTracking(db, "viewer", saved.job_id, true, null, seen);
  assert.equal(error, null);
  assert.equal(rows.length, 0);
});

test("unsaving a row that already had notes when the page loaded is also refused", async () => {
  const seen = "2026-12-18T10:00:00.000000+00:00";
  const { db, rows } = statefulDatabase([{ user_id: "viewer", job_id: saved.job_id, status: "saved", notes: "prep", applied_at: null, follow_up_on: null, updated_at: seen }]);
  const { error } = await writeTracking(db, "viewer", saved.job_id, true, null, seen);
  assert.ok(error);
  assert.equal(rows.length, 1);
});

test("tracking lookups carry the version the write will be guarded by", async () => {
  const { db, requests } = mockDatabase([{ ...saved, updated_at: "2026-12-18T10:00:00.123456+00:00" }]);
  const { tracked } = await fetchTracking(db, "viewer", groups([identity]));
  assert.deepEqual(tracked.get(identity), { jobId: saved.job_id, status: "saved", updatedAt: "2026-12-18T10:00:00.123456+00:00" });
  assert.equal(requests[0].searchParams.get("select"), "job_id,status,updated_at,jobs!inner(identity)");
});

test("a saved shortlink is tracked under the merged board identity", async () => {
  const short = "url:https://go.vansh.nyc/short";
  const { db, requests } = mockDatabase([{ ...saved, jobs: { identity: short } }]);
  const { tracked } = await fetchTracking(db, "viewer", [{ identity, member_identities: [identity, short] }]);
  assert.deepEqual(tracked.get(identity), { jobId: saved.job_id, status: "saved", updatedAt: saved.updated_at });
  assert.match(requests[0].searchParams.get("jobs.identity")!, /go.vansh.nyc/);
});

test("multiple histories across members are flagged for review", async () => {
  const short = "url:https://go.vansh.nyc/short";
  const { db } = mockDatabase([saved, { ...saved, job_id: "short:1", jobs: { identity: short } }]);
  const { tracked } = await fetchTracking(db, "viewer", [{ identity, member_identities: [identity, short] }]);
  assert.equal(tracked.get(identity), "multiple");
});

test("a 1,000-opening role uses at most four concurrent tracker queries", async () => {
  const identities = Array.from({ length: 1000 }, (_, i) =>
    "url:https://example.test/role/" + "x".repeat(59) + String(i).padStart(4, "0"));
  const selected = [0, 999].map(i => ({ ...saved, job_id: "saved:" + i, jobs: { identity: identities[i] } }));
  let active = 0, peak = 0, queries = 0;
  const db = createClient<Database>("https://example.test", "placeholder", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async input => {
      queries++;
      peak = Math.max(peak, ++active);
      const filter = new URL(String(input)).searchParams.get("jobs.identity")!;
      const sent: string[] = JSON.parse("[" + filter.slice(4, -1) + "]");
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return Response.json(selected.filter(row => sent.includes(row.jobs.identity)));
    } },
  });
  const result = await fetchTracking(db, "viewer", [{ identity: "single-role", member_identities: identities }]);

  assert.equal(queries, 21);
  assert.deepEqual([...result.tracked], [["single-role", "multiple"]]);
  assert.equal(result.error, null);
  assert.equal(peak, 4);
});

test("a saved new grad opening only marks a new grad row tracked", async () => {
  const newGrad = { ...saved, job_id: "new_grad:greenhouse:acme:123" };
  const { db, requests } = mockDatabase([newGrad]);
  const intern = await fetchTracking(db, "viewer", groups([identity]));
  assert.equal(intern.tracked.size, 0);
  const graduate = await fetchTracking(db, "viewer", [{ ...groups([identity])[0], kind: "new_grad" }]);
  assert.deepEqual([...graduate.tracked.values()], [{ jobId: newGrad.job_id, status: "saved", updatedAt: newGrad.updated_at }]);
  assert.equal(requests.length, 2);
});
