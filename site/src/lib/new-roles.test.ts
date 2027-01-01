import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_FILTERS } from "./feed.ts";
import { countNewRoles, newRolesDue, newRolesUrl } from "./new-roles.ts";

const MIN = 60_000, built = Date.UTC(2027, 0, 1, 12);

test("an open page is checked only once it is ten minutes old, and then every ten minutes at most", () => {
  assert.equal(newRolesDue(built, built + 9 * MIN), false);
  assert.equal(newRolesDue(built, built + 10 * MIN), true);
  assert.equal(newRolesDue(built + 10 * MIN, built + 15 * MIN), false);
});

test("the check asks for roles that arrived after the page's feed was built, with the same filters", () => {
  const url = new URL(newRolesUrl({ ...DEFAULT_FILTERS, q: "software", posted: "24h" }, built, null)!, "https://intrn.invalid");
  assert.equal(url.pathname, "/api/feed/watch");
  assert.equal(url.searchParams.get("q"), "software");
  assert.equal(url.searchParams.get("since"), String(built));
  assert.equal(url.searchParams.has("viewer"), false);
});

test("a personal company list names its account, so another account's answer is refused", () => {
  const url = new URL(newRolesUrl({ ...DEFAULT_FILTERS, top: true }, built, "me")!, "https://intrn.invalid");
  assert.equal(url.searchParams.get("viewer"), "me");
});

test("For you and a page without a build time are never checked", () => {
  assert.equal(newRolesUrl({ ...DEFAULT_FILTERS, forYou: true }, built, "me"), null);
  assert.equal(newRolesUrl(DEFAULT_FILTERS, null, null), null);
});

test("only a valid answer counts", () => {
  assert.deepEqual(countNewRoles({ hits: [{}, {}], more: false }), { count: 2, more: false });
  assert.deepEqual(countNewRoles({ hits: [{}], more: true }), { count: 1, more: true });
  for (const bad of [null, {}, { hits: "x" }, { hits: [] }]) assert.equal(countNewRoles(bad), null);
});
