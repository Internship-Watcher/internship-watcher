import assert from "node:assert/strict";
import { test } from "node:test";
import { clearAccountBrowserData, deleteFailureMessage } from "./account-delete-client.ts";

test("each delete failure says what happened", () => {
  for (const status of [401, 409]) {
    assert.equal(deleteFailureMessage(status), "Your signed-in account changed. Refresh and try again.");
  }
  assert.match(deleteFailureMessage(429), /in a minute/);
  for (const status of [400, 403, 413, 503]) {
    assert.equal(deleteFailureMessage(status), "We couldn’t delete your account. Nothing was removed. Please try again.");
  }
  // No answer, a failed delete call (502) or an unexpected status leaves the outcome unknown.
  for (const status of [null, 500, 502, 504]) {
    assert.match(deleteFailureMessage(status), /couldn’t confirm.*Refresh/);
  }
});

test("deleting clears this account's saved search and the visit cookies, nothing else", () => {
  const store = new Map([
    ["intrn:watch:v1:me", "{}"], ["intrn:watch:v1:me:polled", "1"], ["intrn:watch:v1:me:companies", "revision"],
    ["intrn:watch:v1:anon", "{}"], ["theme", "light"],
  ]);
  const cookies: string[] = [];
  const saved = ["localStorage", "window", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { value, configurable: true });
  define("localStorage", { removeItem: (key: string) => void store.delete(key) });
  define("window", { dispatchEvent: () => true });
  define("document", { set cookie(value: string) { cookies.push(value); } });
  try {
    clearAccountBrowserData("me");
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  assert.deepEqual([...store.keys()], ["intrn:watch:v1:anon", "theme"]);
  assert.deepEqual(cookies, ["intrn_lv", "intrn_lv_s", "intrn_lv_new", "intrn_lv_new_s", "intrn_tz"].map((name) => `${name}=; path=/; max-age=0; samesite=lax`));
});
