import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { BRAND } from "./brand.ts";
import { DISCORD_FEEDBACK_URL, ISSUES_URL } from "./contact.ts";
import { moduleUrl, reactStub, testHooks } from "./test-hooks.ts";
import { siteUrl } from "./site-url.ts";

const hooks = testHooks({
  react: reactStub, "react/jsx-runtime": reactStub,
  "next/link": moduleUrl('export default "a";'),
  "@/components/app-link": moduleUrl('export default "a";'),
});
const { default: NotFound, metadata: notFoundMetadata } = await import("../app/not-found.tsx");
const { default: AppLink } = await import("../components/app-link.tsx");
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

test("crawlers may read the home page but not every filter combination", async () => {
  const { default: robots } = await import("../app/robots.ts");
  const [blocked, everyone] = robots().rules as { userAgent: string | string[]; allow?: string | string[]; disallow: string | string[] }[];
  assert.equal(blocked.disallow, "/");
  assert.ok(blocked.userAgent.includes("meta-externalagent"));
  assert.ok(!blocked.userAgent.includes("Googlebot"));
  assert.equal(everyone.userAgent, "*");
  assert.deepEqual(everyone.allow, ["/", "/opengraph-image"], "the preview image's address has a query string");
  assert.ok(everyone.disallow.includes("/*?"), "each filter link is a new address that a server has to build");
  assert.ok(everyone.disallow.includes("/api/"));
  assert.ok(!everyone.disallow.includes("/_next/"), "search engines need the scripts and styles");
});

test("links don't load pages nobody opened", () => {
  const source = new URL("../", import.meta.url);
  const direct = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".tsx") && readFileSync(new URL(file, source), "utf8").includes('from "next/link"'));
  assert.deepEqual(direct, ["components/app-link.tsx"], "import Link from @/components/app-link instead");
  assert.equal(AppLink({ href: "/tracker", children: "Tracker" }).props.prefetch, false);
});

test("the job list, sign-in page and header don't load the sign-in library up front", () => {
  const source = new URL("../", import.meta.url);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(new URL(file, source), "utf8");
    for (const [, name] of text.matchAll(/^(?:import|export) (?!type\b)[^;]*?from "([^"]+)"/gm)) {
      const base = name.startsWith("@/") ? new URL(name.slice(2), source) : name.startsWith(".") ? new URL(name, new URL(file, source)) : null;
      const found = base && ["", ".ts", ".tsx"].map(end => base.href + end).find(href => /\.tsx?$/.test(href) && existsSync(new URL(href)));
      if (found) visit(found.slice(source.href.length));
    }
  };
  for (const page of ["app/layout.tsx", "app/page.tsx", "app/login/page.tsx"]) visit(page);
  assert.ok(seen.has("components/feed/job-row.tsx") && seen.has("components/shell/user-menu.tsx"));
  assert.ok(!seen.has("lib/supabase/client.ts"), "use loadClient from lib/supabase/lazy-client.ts");
});

test("other sites can't show this one inside their pages", async () => {
  const { default: config } = await import(new URL("../../next.config.mjs", import.meta.url).href);
  const everywhere = (await config.headers()).find((rule: { source: string }) => rule.source === "/:path*");
  const headers = Object.fromEntries(everywhere.headers.map(({ key, value }: { key: string; value: string }) => [key, value]));
  assert.equal(headers["Content-Security-Policy"], "frame-ancestors 'none'");
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
});
