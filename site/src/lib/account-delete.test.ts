import assert from "node:assert/strict";
import test from "node:test";
import { deleteAccount, type AccountDeleteDeps } from "./account-delete.ts";
import { createRateLimiter } from "./rate-limit.ts";

const origin = "https://watcher.example";
const userId = "00000000-0000-0000-0000-00000000000a";
const anotherUserId = "00000000-0000-0000-0000-00000000000b";
const confirmation = JSON.stringify({ confirm: "DELETE", userId });

function makeRequest({ body = confirmation, headers = { Origin: origin }, url = origin }:
  { body?: string; headers?: HeadersInit; url?: string } = {}) {
  return new Request(`${url}/api/account/delete`, { method: "POST", headers, body });
}

function setup(overrides: Partial<AccountDeleteDeps> = {}) {
  const calls: unknown[] = [];
  const deps: AccountDeleteDeps = {
    async getUser() {
      calls.push("verify");
      return { data: { user: { id: userId } }, error: null };
    },
    limit(id) { calls.push(["limit", id]); return 0; },
    async deleteUser(...args) {
      calls.push(["delete", ...args]);
      return { error: null };
    },
    async clearSession() { calls.push("clear cookies"); },
    ...overrides,
  };
  return { calls, deps, run: (request = makeRequest()) => deleteAccount(request, "test-key", deps) };
}

async function assertResponse(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
}

test("rejects missing, foreign, malformed and different-scheme origins before reading the body", async () => {
  const { run, calls } = setup();
  for (const headers of [new Headers(), new Headers({ Origin: "https://other.example" }), new Headers({ Origin: "null" }),
    new Headers({ Origin: "http://watcher.example" }), new Headers({ Origin: `${origin}/path` })]) {
    const request = makeRequest({ headers });
    await assertResponse(await run(request), 403);
    assert.equal(request.bodyUsed, false);
  }
  assert.deepEqual(calls, []);
});

test("matches the public origin through a reverse proxy and refuses the internal origin", async () => {
  const { run, calls } = setup();
  const url = "http://proxy.internal:3000";
  const headers = { Host: "proxy.internal:3000", "X-Forwarded-Host": "watcher.example", "X-Forwarded-Proto": "https" };
  await assertResponse(await run(makeRequest({ url, headers: { ...headers, Origin: url } })), 403);
  assert.deepEqual(calls, []);
  await assertResponse(await run(makeRequest({ url, headers: { ...headers, Origin: origin } })), 204);
});

test("uses the request Host when the server URL has been normalized", async () => {
  const { run } = setup();
  await assertResponse(await run(makeRequest({ url: "http://localhost:3000", headers: {
    Host: "127.0.0.1:3000", Origin: "http://127.0.0.1:3000",
  } })), 204);
});

test("rejects invalid JSON and invalid confirmation fields before checking auth", async () => {
  const { run, calls } = setup();
  for (const body of ["{", "null", "[]", '{"confirm":"delete","userId":"a"}',
    '{"confirm":"DELETE"}', '{"confirm":"DELETE","userId":" "}', '{"confirm":"DELETE","userId":42}']) {
    await assertResponse(await run(makeRequest({ body })), 400);
  }
  assert.deepEqual(calls, []);
});

test("rejects both declared and actual oversized bodies before checking auth", async () => {
  const { run, calls } = setup();
  await assertResponse(await run(makeRequest({ headers: { Origin: origin, "Content-Length": "99999" } })), 413);
  await assertResponse(await run(makeRequest({ body: confirmation + " ".repeat(99999) })), 413);
  assert.deepEqual(calls, []);
});

test("refuses requests without a verified session", async () => {
  for (const error of [null, { status: 401 }, { status: 403 }]) {
    const { run, calls } = setup({ getUser: async () => ({ data: { user: null }, error }) });
    await assertResponse(await run(), 401);
    assert.deepEqual(calls, []);
  }
});

test("reports an upstream verification failure without deleting anything", async () => {
  const { run, calls } = setup({ getUser: async () => ({ data: { user: null }, error: { status: 503 } }) });
  await assertResponse(await run(), 502);
  assert.deepEqual(calls, []);
});

test("refuses a confirmation from a tab showing a different account before applying the rate limit", async () => {
  const { run, calls } = setup();
  await assertResponse(await run(makeRequest({ body: JSON.stringify({ confirm: "DELETE", userId: anotherUserId }) })), 409);
  assert.deepEqual(calls, ["verify"]);
});

test("rate limits by verified user before checking the key or deleting", async () => {
  const limit = createRateLimiter({ limit: 1, windowMs: 60_000 }, () => 0);
  const { calls, deps } = setup({ limit });
  await assertResponse(await deleteAccount(makeRequest(), undefined, deps), 503);
  const response = await deleteAccount(makeRequest(), undefined, deps);
  assert.equal(response.headers.get("retry-after"), "60");
  await assertResponse(response, 429);
  assert.deepEqual(calls, ["verify", "verify"]);
});

test("returns 503 without an admin key and leaves the session intact", async () => {
  const { deps, calls } = setup();
  await assertResponse(await deleteAccount(makeRequest(), undefined, deps), 503);
  assert.deepEqual(calls, ["verify", ["limit", userId]]);
});

test("hard deletes the verified user and clears session cookies after success", async () => {
  const { run, calls } = setup();
  await assertResponse(await run(), 204);
  assert.deepEqual(calls, ["verify", ["limit", userId], ["delete", userId, "test-key", false], "clear cookies"]);
});

test("treats a user already gone at the admin step as success and clears session cookies", async () => {
  const { run, calls } = setup({ deleteUser: async () => ({ error: { code: "user_not_found" } }) });
  await assertResponse(await run(), 204);
  assert.deepEqual(calls, ["verify", ["limit", userId], "clear cookies"]);
});

test("returns a bare 502 for admin errors or exceptions and leaves the session intact", async () => {
  for (const deleteUser of [async () => ({ error: { code: "unexpected_failure", message: "private details" } }),
    async () => { throw new Error("private details"); }]) {
    const { run, calls } = setup({ deleteUser });
    await assertResponse(await run(), 502);
    assert.deepEqual(calls, ["verify", ["limit", userId]]);
  }
});

test("still reports success when the account is gone but its cookies could not be cleared", async () => {
  const { run } = setup({ clearSession: async () => { throw new Error("cookie store failed"); } });
  await assertResponse(await run(), 204);
});
