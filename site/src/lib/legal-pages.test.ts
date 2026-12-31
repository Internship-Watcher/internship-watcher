import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTACT_EMAIL } from "./contact.ts";
import { moduleUrl, reactStub, testHooks } from "./test-hooks.ts";

const link = moduleUrl('export default "a";');
const hooks = testHooks({ react: reactStub, "react/jsx-runtime": reactStub, "@/components/app-link": link,
  "next/navigation": moduleUrl("export const redirect = () => {};"),
  "@/lib/supabase/server": moduleUrl("export const getPageViewer = async () => ({ viewer: null });"),
  "@/lib/supabase/providers": moduleUrl("export const getProviders = async () => ({});"),
  "@/components/oauth-buttons": moduleUrl('export const OAuthButtons = "sign-in-buttons";'),
  "@/components/shell/horizon": moduleUrl('export const Horizon = "horizon";'),
  "@/styles/settings.css": moduleUrl("") });
const pages = {
  terms: (await import("../app/terms/page.tsx")).default, privacy: (await import("../app/privacy/page.tsx")).default,
  credits: (await import("../app/credits/page.tsx")).default,
};
const { default: Login } = await import("../app/login/page.tsx");
const { Footer } = await import("../components/shell/footer.tsx");
hooks.deregister();

type Element = { type: unknown; props: { children?: unknown; href?: string } };
/** The page's text, with links as [href] and the sign-in buttons as a marker. */
function flat(node: unknown): string {
  if (Array.isArray(node)) return node.map(flat).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node === null || typeof node !== "object") return "";
  const { type, props } = node as Element;
  if (typeof type === "function") return flat(type(props));
  if (type === "sign-in-buttons") return "[buttons]";
  return (props.href ? `[${props.href}]` : "") + flat(props.children);
}

test("the footer links to the terms, privacy policy and credits", () => {
  const footer = flat(Footer());
  for (const path of Object.keys(pages)) assert.ok(footer.includes(`[/${path}]`), path);
});

test("sign-in asks people to agree and confirm their age above the buttons", async () => {
  const page = flat(await Login({ searchParams: Promise.resolve({}) }));
  const notice = page.indexOf("By continuing, you agree to our [/terms]Terms and [/privacy]Privacy Policy, and confirm you’re at least 13.");
  assert.ok(notice >= 0);
  assert.ok(notice < page.indexOf("[buttons]"));
});

test("the terms and privacy policy are finished and give the contact address", () => {
  for (const name of ["terms", "privacy"] as const) {
    const page = flat(pages[name]());
    assert.match(page, /Last updated: \w+ \d{1,2}, 20\d\d/, name);
    assert.ok(page.includes(`[mailto:${CONTACT_EMAIL}]`), name);
    assert.doesNotMatch(page, /\[(Sai|New|Changed|date|contact address|Texas)\b/, name);
  }
});

test("credits carry the notices the MIT-licensed lists require", () => {
  const page = flat(pages.credits());
  for (const notice of ["Copyright (c) 2025 Vansh Bataviya", "Copyright (c) 2026 HackedRico", "Permission is hereby granted, free of charge",
    "The above copyright notice and this permission notice shall be included", "THE SOFTWARE IS PROVIDED \"AS IS\""]) assert.ok(page.includes(notice), notice);
  for (const list of ["SimplifyJobs", "Jobright", "USAJOBS"]) assert.ok(page.includes(list), list);
});

test("Privacy ties saved-search cleanup to confirmed account deletion", () => {
  assert.match(flat(pages.privacy()), /once (?:account |the )?deletion is confirmed/i);
});

test("Privacy explains where to remove a phone if sign-out cleanup cannot finish", () => {
  assert.match(flat(pages.privacy()), /if .*can’t finish.*remove .*phone.*Settings/i);
});
