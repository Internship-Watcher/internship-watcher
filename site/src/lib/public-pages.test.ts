import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizePath } from "./analytics-collect.ts";
import { BRAND } from "./brand.ts";
import { DISCORD_FEEDBACK_URL, ISSUES_URL } from "./contact.ts";
import { moduleUrl, reactStub, testHooks } from "./test-hooks.ts";
import { siteUrl } from "./site-url.ts";

const hooks = testHooks({
  react: reactStub, "react/jsx-runtime": reactStub,
  "next/link": moduleUrl('export default "a";'),
});
const { default: NotFound, metadata: notFoundMetadata } = await import("../app/not-found.tsx");
hooks.deregister();

test("the site address prefers the configured URL, then Vercel's, then localhost", () => {
  const vercel = "intrn.vercel.app";
  assert.equal(siteUrl({ NEXT_PUBLIC_SITE_URL: "https://example.test/", VERCEL_PROJECT_PRODUCTION_URL: vercel }).href, "https://example.test/");
  assert.equal(siteUrl({ NEXT_PUBLIC_SITE_URL: " example.test " }).href, "https://example.test/");
  assert.equal(siteUrl({ NEXT_PUBLIC_SITE_URL: "", VERCEL_PROJECT_PRODUCTION_URL: vercel }).href, "https://intrn.vercel.app/");
  assert.equal(siteUrl({}).href, "http://localhost:3000/");
});

test("a malformed site address is skipped instead of throwing", () => {
  for (const bad of ["http://", "not a url", "ftp://example.test", "https://[oops"]) {
    assert.equal(siteUrl({ NEXT_PUBLIC_SITE_URL: bad, VERCEL_PROJECT_PRODUCTION_URL: "intrn.vercel.app" }).href, "https://intrn.vercel.app/", bad);
    assert.equal(siteUrl({ NEXT_PUBLIC_SITE_URL: bad, VERCEL_PROJECT_PRODUCTION_URL: bad }).href, "http://localhost:3000/", bad);
  }
});

test("contact constants: the public issues link, and no Discord link yet", () => {
  assert.equal(ISSUES_URL, "https://github.com/Internship-Watcher/internship-watcher/issues/new");
  assert.equal(DISCORD_FEEDBACK_URL, null);
});

test("page views record the privacy and terms pages by name", () => {
  assert.equal(sanitizePath("/privacy"), "/privacy");
  assert.equal(sanitizePath("/terms/"), "/terms");
  assert.equal(sanitizePath("/phone-alerts"), "/phone-alerts");
});

test("the not-found page is titled and links back to the job list", () => {
  assert.equal(notFoundMetadata.title, `Page not found · ${BRAND}`);
  const found: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const { type, props } = node as { type: unknown; props: { href?: string; children?: unknown } };
    if (type === "a" && props.href) found.push(props.href);
    walk(props.children);
  };
  walk(NotFound());
  assert.deepEqual(found, ["/"]);
});
