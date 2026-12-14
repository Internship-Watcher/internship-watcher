import { test } from "node:test";
import assert from "node:assert/strict";
import { authCallbackUrl, loginHref, safeNextPath } from "./utils.ts";

const origin = "http://127.0.0.1:3000";

test("a login retry preserves exact filters, duplicate keys and protected destinations", () => {
  for (const next of ["/?q=C%2B%2B&loc=Austin%2C+TX&cat=SWE&cat=Data", "/tracker?status=saved", "/settings#companies"]) {
    const callback = new URL(authCallbackUrl(origin, next));
    assert.equal(callback.pathname, "/auth/callback");
    const destination = safeNextPath(callback.searchParams.get("next"), origin);
    assert.equal(destination, next);
    for (const reason of ["cancelled", "failed"] as const) {
      const retry: URL = new URL(loginHref(destination, reason), origin);
      assert.equal(retry.searchParams.get("error"), reason);
      assert.equal(retry.searchParams.get("next"), next);
    }
  }
});

test("login rejects nonlocal and recursive destinations", () => {
  for (const value of ["//example.org", "/login?next=/login", "/auth/callback/", "/a/..//example.org", "https://example.org", "/%5C"]) {
    assert.equal(safeNextPath(value, origin), null);
  }
});
