import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";
import { loadProfile } from "./recommendation-profile.ts";

const preferences = { roles: ["Engineer"], locations: ["Remote"], terms: [], exclude_roles: [], categories: [], keep_unknown_terms: false, only_top_companies: true };
const records = [
  { job_id: "simplify:same", status: "saved", jobs: { identity: "same", title: "Intern", category: "Engineering" } },
  { job_id: "simplify:applied", status: "applied", jobs: { identity: "applied", title: "Applied role", category: "Engineering" } },
  { job_id: "simplify:same", status: "saved", jobs: { identity: "same", title: "Intern", category: "Engineering" } },
];

function mockDatabase(handler: (url: URL) => Response) {
  const requests: URL[] = [];
  const db = createClient<Database>("https://example.test", "placeholder", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      return handler(url);
    } },
  });
  return { db, requests };
}

test("loads preferences and all tracked identities while deduplicating saved roles", async () => {
  const { db, requests } = mockDatabase((url) => url.pathname.endsWith("user_preferences")
    ? Response.json(preferences)
    : Response.json(records));
  const profile = await loadProfile(db, "viewer", ["Acme", "Acme", "Other"]);
  assert.deepEqual(profile.preferences, preferences);
  assert.deepEqual(profile.topCompanies, ["Acme", "Other"]);
  assert.deepEqual(profile.tracked, new Set(["same", "applied"]));
  assert.deepEqual(profile.saved, [{ title: "Intern", category: "Engineering" }]);
  const preferenceRequest = requests.find(url => url.pathname.endsWith("user_preferences"))!;
  const jobsRequest = requests.find(url => url.pathname.endsWith("user_jobs"))!;
  assert.equal(preferenceRequest.searchParams.get("user_id"), "eq.viewer");
  assert.equal(jobsRequest.searchParams.get("user_id"), "eq.viewer");
  assert.equal(jobsRequest.searchParams.get("select"), "job_id,status,jobs!inner(identity,title,category)");
  assert.equal(jobsRequest.searchParams.get("order"), "job_id.asc");
  assert.equal(jobsRequest.searchParams.has("notes"), false);
});

test("returns an empty profile history for no tracked jobs", async () => {
  const { db } = mockDatabase((url) => url.pathname.endsWith("user_preferences") ? Response.json(preferences) : Response.json([]));
  const profile = await loadProfile(db, "viewer", []);
  assert.equal(profile.tracked.size, 0);
  assert.deepEqual(profile.saved, []);
});

test("throws when preferences are missing or either read fails", async () => {
  const missing = mockDatabase((url) => url.pathname.endsWith("user_preferences") ? Response.json(null) : Response.json([]));
  await assert.rejects(loadProfile(missing.db, "viewer", []), /preferences are missing/);
  const preferenceFailure = mockDatabase(() => Response.json({ message: "denied" }, { status: 403 }));
  await assert.rejects(loadProfile(preferenceFailure.db, "viewer", []), /Could not load user preferences/);
  const jobsFailure = mockDatabase((url) => url.pathname.endsWith("user_preferences")
    ? Response.json(preferences)
    : Response.json({ message: "denied" }, { status: 403 }));
  await assert.rejects(loadProfile(jobsFailure.db, "viewer", []), /Could not load tracked jobs/);
});

test("paginates user jobs until a short page", async () => {
  const page = Array.from({ length: 1000 }, (_, index) => ({ job_id: `simplify:${index}`, status: "applied", jobs: { identity: `role-${index}`, title: "Role", category: null } }));
  const { db, requests } = mockDatabase((url) => {
    if (url.pathname.endsWith("user_preferences")) return Response.json(preferences);
    return Response.json(url.searchParams.get("offset") === "1000" ? [{ job_id: "simplify:last", status: "saved", jobs: { identity: "last", title: "Last", category: null } }] : page);
  });
  const profile = await loadProfile(db, "viewer", []);
  assert.equal(profile.tracked.size, 1001);
  const pages = requests.filter(url => url.pathname.endsWith("user_jobs"));
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map(url => url.searchParams.get("offset")), ["0", "1000"]);
  assert.ok(pages.every(url => url.searchParams.get("order") === "job_id.asc"));
  assert.equal(profile.tracked.has("role-0"), true);
  assert.equal(profile.tracked.has("role-999"), true);
  assert.equal(profile.tracked.has("last"), true);
  assert.deepEqual(profile.saved, [{ title: "Last", category: null }]);
});

test("recommendation history stays within the selected job kind", async () => {
  const jobs = [
    { ...records[0], job_id: "new_grad:greenhouse:acme:99" },
    { ...records[1], job_id: "simplify:123" },
  ];
  const { db } = mockDatabase((url) => Response.json(url.pathname.endsWith("user_preferences") ? preferences : jobs));
  assert.deepEqual((await loadProfile(db, "viewer", [])).tracked, new Set(["applied"]));
  assert.deepEqual((await loadProfile(db, "viewer", [], "new_grad")).tracked, new Set(["same"]));
});
