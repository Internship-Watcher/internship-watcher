import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";
import { clearDismissals, loadDismissals, setDismissed } from "./dismissals.ts";

test("unhide all deletes only this account's dismissals and reports failure", async () => {
  const calls: [URL, RequestInit | undefined][] = [];
  await clearDismissals(mock(async (url, init) => {
    calls.push([new URL(String(url)), init]);
    return new Response(null, { status: 204 });
  }), "viewer");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].pathname, "/rest/v1/recommendation_dismissals");
  assert.equal(calls[0][1]?.method, "DELETE");
  assert.equal(calls[0][0].search, "?user_id=eq.viewer");
  const denied = mock(async () => Response.json({ code: "42501" }, { status: 403 }));
  await assert.rejects(clearDismissals(denied, "viewer"));
});

function mock(fetch: typeof globalThis.fetch) {
  return createClient<Database>("https://example.test", "anon", {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch },
  });
}

test("dismissal writes and undo address only this account and identity", async () => {
  const identity = "https://example.com/job?a=1&b=2";
  const calls: [URL, RequestInit | undefined][] = [];
  const db = mock(async (url, init) => {
    calls.push([new URL(String(url)), init]);
    return new Response(null, { status: 204 });
  });
  await setDismissed(db, "viewer", identity, true);
  await setDismissed(db, "viewer", identity, false);
  assert.equal(calls[0][0].pathname, "/rest/v1/recommendation_dismissals");
  assert.deepEqual(JSON.parse(String(calls[0][1]?.body)), { user_id: "viewer", identity });
  assert.equal(calls[1][1]?.method, "DELETE");
  assert.equal(calls[1][0].searchParams.get("user_id"), "eq.viewer");
  assert.equal(calls[1][0].searchParams.get("identity"), "eq." + identity);
});

test("load every page; only missing schema disables the control", async () => {
  const urls: URL[] = [];
  const db = mock(async url => {
    urls.push(new URL(String(url)));
    return Response.json(urls.length === 1 ? Array(1000).fill({ identity: "first" }) : [{ identity: "last" }]);
  });
  assert.deepEqual(await loadDismissals(db, "viewer"), new Set(["first", "last"]));
  assert.equal(urls[1].searchParams.get("offset"), "1000");
  assert.equal(urls[1].searchParams.get("user_id"), "eq.viewer");
  const missing = mock(async () => Response.json({ code: "PGRST205" }, { status: 404 }));
  assert.equal(await loadDismissals(missing, "viewer"), null);
  const denied = mock(async () => Response.json({ code: "42501" }, { status: 403 }));
  await assert.rejects(loadDismissals(denied, "viewer"));
  await assert.rejects(setDismissed(denied, "viewer", "key", true));
});
