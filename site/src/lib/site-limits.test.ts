import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { watchPollDelay, watchNeedsCheck, matchedWatchGeneration } from "./watch-gate.ts";
import { verifyViewer, sessionCookieName, hasSessionCookie, sessionUnavailable } from "./supabase/viewer.ts";
import { companyAssetRevision } from "../../scripts/company-assets.mjs";
import { prepareFeed } from "./feed-selection.ts";
import type { Candidate } from "./recommendation-types.ts";

test("icon URLs change with the bytes and the published URLs get long cache headers", async () => {
  assert.notEqual(companyAssetRevision([["acme.png", Buffer.from("1")]]),
    companyAssetRevision([["acme.png", Buffer.from("2")]]));
  const { default: config } = await import("../../next.config.mjs");
  const rules = await config.headers!();
  assert.match(rules.find(rule => rule.source.startsWith("/company-icons/"))?.headers[0].value ?? "", /max-age=31536000.*immutable/);
  assert.match(await readFile(new URL("../components/feed/company-mark.tsx", import.meta.url), "utf8"), /company-icons.*NEXT_PUBLIC_COMPANY_ICON_REV/);
});

test("an unchanged public generation skips a private check, except for a missing marker or unfinished work", () => {
  assert.equal(watchNeedsCheck("27:2:3", "27:2:3"), false);
  assert.equal(watchNeedsCheck("27:2:3", "27:2:3", 100, 100), true);
  assert.equal(watchNeedsCheck("27:2:3", "28:2:3"), true);
  assert.equal(watchNeedsCheck("27:2:3", "27:3:3"), true);
  assert.equal(watchNeedsCheck("27:2:3", "27:2:4"), true);
  assert.equal(watchNeedsCheck(undefined, "27:2:3"), true);
  assert.equal(watchNeedsCheck("27:2:3", null), true);
  assert.equal(matchedWatchGeneration(["27:2:3", "27:2:3"], false), "27:2:3");
  assert.equal(matchedWatchGeneration(["26:2:3", "27:2:3"], false), undefined);
  assert.equal(matchedWatchGeneration(["27:2:3"], true), undefined);
});

test("the hidden tab checks less often and wakes immediately when shown", () => {
  assert.ok(watchPollDelay(true, false) > watchPollDelay(false, false));
  assert.ok(watchPollDelay(true, false) <= 9 * 60_000);
  assert.equal(watchPollDelay(false, true), 0);
});

test("signed-out requests never verify an access token", async () => {
  const name = sessionCookieName("https://project.supabase.co");
  assert.equal(hasSessionCookie([{ name: name + "-code-verifier" }], name), false);
  assert.equal(hasSessionCookie([{ name: name + ".0" }], name), true);
  const { user } = await verifyViewer({
    getSession: async () => ({ data: { session: null }, error: null }),
    getUser: async () => { throw Error("unexpected auth call"); },
  }, () => undefined);
  assert.equal(user, null);
});

test("an expired token uses the identity verified by the refresh response", async () => {
  const trusted = { id: "real" };
  const { user } = await verifyViewer({
    getSession: async () => ({ data: { session: { access_token: "rotated", user: { id: "cookie" } } }, error: null }),
    getUser: async () => { throw Error("unexpected second auth call"); },
  }, token => token === "rotated" ? trusted : undefined);
  assert.deepEqual(user, trusted);
});

test("a forged cookie cannot authenticate as its embedded user", async () => {
  const invalid = { name: "AuthApiError" };
  const { user, error } = await verifyViewer({
    getSession: async () => ({ data: { session: { access_token: "forged", user: { id: "owner" } } }, error: null }),
    getUser: async token => {
      assert.equal(token, "forged");
      return { data: { user: null }, error: invalid };
    },
  }, () => undefined);
  assert.equal(user, null);
  assert.equal(error, invalid);
});

test("a refreshed feed reuses prepared entries for unchanged jobs", () => {
  const job = { id: "a", company: "Acme", title: "Software Engineer Intern", location: "Seattle", category: null,
    first_seen: "2026-12-30T00:00:00Z", last_seen: "2026-12-30T00:00:00Z" } as Candidate;
  assert.equal(prepareFeed([job])[0], prepareFeed([job])[0]);
});

test("watch selection returns the same roles without building page summaries", async () => {
  const { selectFeed } = await import("./feed-selection.ts");
  const { DEFAULT_FILTERS } = await import("./feed.ts");
  const now = Date.now();
  const timestamp = new Date(now - 1000).toISOString();
  const jobs = [{ id: "a", company: "Acme", title: "Software Engineer Intern", location: "Seattle", category: null,
    first_seen: timestamp, last_seen: timestamp }] as Candidate[];
  const context = { now, lastVisit: now - 10_000, topCompanies: ["Acme"] };
  const watch = selectFeed(jobs, DEFAULT_FILTERS, context, now - 10_000);
  assert.deepEqual(watch.jobs, selectFeed(jobs, DEFAULT_FILTERS, context).jobs);
  assert.equal(watch.companyCounts.size, 0);
  assert.equal(watch.digest.total, 0);
});

test("the installed Supabase SDK rotates an expired cookie and supplies verified identity in one request", async t => {
  const { createServerClient } = await import("@supabase/ssr");
  const { trackRefresh } = await import("./supabase/viewer.ts");
  const url = "https://site-limits.invalid";
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const access = (exp: number) => encode({ alg: "HS256" }) + "." + encode({ exp }) + ".fixture";
  const user = { id: "verified-from-refresh" };
  const cookie = { name: sessionCookieName(url), value: "base64-" + encode({
    access_token: access(now - 10), refresh_token: "expired-session-refresh", expires_at: now - 10,
    user: { id: "unverified-from-cookie" },
  }) };
  const mock = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(String(input), url + "/auth/v1/token?grant_type=refresh_token");
    return Response.json({ user, access_token: access(now + 3600), refresh_token: "rotated-refresh", expires_in: 3600 });
  });
  let rotated = "";
  const receipt = trackRefresh(url);
  const db = createServerClient(url, "fixture", { global: { fetch: receipt.fetch },
    cookies: { getAll: () => [cookie], setAll: cookies => { rotated = cookies[0].value; } },
  });
  assert.deepEqual(await verifyViewer(db.auth, receipt.user), { user, error: null });
  assert.ok(rotated && rotated !== cookie.value);
  assert.equal(mock.mock.callCount(), 1);
});

test("a page never spends the refresh token, because it could not save the new cookies", async t => {
  const { createServerClient } = await import("@supabase/ssr");
  const { refuseRefresh } = await import("./supabase/viewer.ts");
  const url = "https://site-limits.invalid";
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) - 10;
  const cookie = { name: sessionCookieName(url), value: "base64-" + encode({
    access_token: encode({ alg: "HS256" }) + "." + encode({ exp }) + ".fixture", refresh_token: "still-good", expires_at: exp,
    user: { id: "unverified-from-cookie" },
  }) };
  const mock = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected auth call"); });
  const db = createServerClient(url, "fixture", { global: { fetch: refuseRefresh(url) },
    cookies: { getAll: () => [cookie], setAll: () => {} },
  });
  const { user, error } = await verifyViewer(db.auth);
  assert.equal(user, null);
  assert.ok(error && error.name !== "AuthSessionMissingError");
  assert.equal(sessionUnavailable(error), true);
  assert.equal(mock.mock.callCount(), 0);
});

test("an unreachable Supabase stops the refresh within seconds", async t => {
  const { createServerClient } = await import("@supabase/ssr");
  const { limitRefresh } = await import("./supabase/viewer.ts");
  const url = "https://site-limits.invalid";
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) - 10;
  const cookie = { name: sessionCookieName(url), value: "base64-" + encode({
    access_token: encode({ alg: "HS256" }) + "." + encode({ exp }) + ".fixture", refresh_token: "still-good", expires_at: exp,
    user: { id: "unverified-from-cookie" },
  }) };
  const mock = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const db = createServerClient(url, "fixture", { global: { fetch: limitRefresh(url, 500) },
    cookies: { getAll: () => [cookie], setAll: () => {} },
  });
  const started = Date.now();
  const { error } = await db.auth.getSession();
  assert.equal(sessionUnavailable(error), true);
  assert.ok(Date.now() - started < 3000);
  assert.ok(mock.mock.callCount() >= 2, "it retries before giving up");
});

test("a session is unavailable only when it couldn't be checked, not when it was rejected", () => {
  assert.equal(sessionUnavailable({ name: "AuthRetryableFetchError" }), true);
  for (const error of [null, { name: "AuthSessionMissingError" }, { name: "AuthApiError" },
    { name: "AuthApiError", code: "refresh_token_not_found" }]) assert.equal(sessionUnavailable(error), false);
});

test("no request header can name the viewer, and pages use the client that cannot refresh", async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  for (const path of ["../middleware.ts", "./supabase/server.ts", "./supabase/viewer.ts"]) {
    assert.doesNotMatch(await read(path), /refreshed-viewer|REFRESHED_VIEWER/);
  }
  assert.doesNotMatch(await read("./supabase/server.ts"), /\bheaders\(/);
  for (const page of ["layout", "page", "login/page", "tracker/page", "settings/page"]) {
    assert.doesNotMatch(await read(`../app/${page}.tsx`), /\bcreateClient\b/, page);
  }
});

test("old matches still anchor a grouped role when watch results are limited to a cursor window", async () => {
  const { selectFeed } = await import("./feed-selection.ts");
  const { DEFAULT_FILTERS } = await import("./feed.ts");
  const now = Date.now();
  const job = (id: string, title: string, minutes: number) => ({
    id, company: "Acme", title, location: "Seattle", category: null,
    first_seen: new Date(now - minutes * 60_000).toISOString(), last_seen: new Date(now).toISOString(),
  }) as Candidate;
  const jobs = [job("new", "Software Engineer Intern", 1), job("old", "Software Engineer Intern", 20),
    job("fresh", "Design Intern", 1)];
  const context = { now, lastVisit: null, topCompanies: ["Acme"] };
  const watch = selectFeed(jobs, { ...DEFAULT_FILTERS, top: true }, context, now - 5 * 60_000);
  assert.deepEqual(watch.jobs.map(row => row.id), ["fresh"]);
});

test("the watch scans behind its cursor only as far back as a newer posting index needs", async () => {
  const { lateWatchFrom } = await import("./watch-poll.ts");
  const now = Date.now();
  const indexAt = now - 20 * 60_000;
  const since = now - 3 * 86_400_000;
  assert.equal(lateWatchFrom(since, indexAt, indexAt, null), null);
  assert.equal(lateWatchFrom(since, indexAt, now, null), indexAt - 3600_000);
  assert.equal(lateWatchFrom(since, indexAt, now, now), indexAt - 48 * 3600_000);
  assert.equal(lateWatchFrom(indexAt, indexAt, now, now), indexAt);
});
