import assert from "node:assert/strict";
import test from "node:test";
import { clientKey, createRateLimiter } from "./rate-limit.ts";

test("allows up to the limit per window, then reports seconds to retry", () => {
  let now = 0;
  const limit = createRateLimiter({ limit: 3, windowMs: 60_000 }, () => now);
  assert.deepEqual([limit("a"), limit("a"), limit("a")], [0, 0, 0]);
  now = 20_000;
  assert.equal(limit("a"), 40);
  assert.equal(limit("b"), 0, "keys are independent");
  now = 60_000;
  assert.equal(limit("a"), 0, "a new window starts fresh");
});

test("memory stays bounded under many distinct keys", () => {
  let now = 0;
  const limit = createRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 100 }, () => now);
  for (let i = 0; i < 1000; i++) limit(`k${i}`);
  assert.ok(limit.size() <= 100);
  now = 5000;
  limit("x");
  assert.ok(limit.size() <= 100);
});

test("client key uses the first forwarded address and tolerates absence", () => {
  assert.equal(clientKey(new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" })), "1.2.3.4");
  assert.equal(clientKey(new Headers({ "x-real-ip": "5.6.7.8" })), "5.6.7.8");
  assert.equal(clientKey(new Headers()), "unknown");
  assert.equal(clientKey(new Headers({ "x-forwarded-for": "x".repeat(500) })).length <= 64, true);
});
