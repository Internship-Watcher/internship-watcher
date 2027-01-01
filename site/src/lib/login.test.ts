import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { limitRefresh, sessionUnavailable, verifyViewer } from "./supabase/viewer.ts";
import { authCallbackUrl, loginHref, safeNextPath } from "./utils.ts";

const origin = "http://127.0.0.1:3000";

const clientModule = "data:text/javascript," + encodeURIComponent(
  `export const callbackAuth = { exchangeCodeForSession: async () => ({ error: null }) };
   export const middlewareAuth = { getUser: async () => ({ data: { user: null } }),
     getSession: async () => ({ data: { session: null }, error: null }) };
   export const createClient = async () => ({ auth: callbackAuth });
   export const createServerClient = (url, key, options) => { middlewareAuth.cookies = options.cookies; return { auth: middlewareAuth }; };`,
);

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/supabase/server" || specifier === "@supabase/ssr") return next(clientModule, context);
    if (specifier.startsWith("@/")) return next(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, context);
    if (specifier === "next/server") return next("next/server.js", context);
    return next(specifier, context);
  },
});
const { GET } = await import("../app/auth/callback/route.ts");
const { middleware, config } = await import("../middleware.ts");
const { NextRequest } = await import("next/server");
const { callbackAuth, middlewareAuth } = await import(clientModule) as {
  callbackAuth: { exchangeCodeForSession: (code: string) => Promise<{ error: Error | null }> };
  middlewareAuth: { getUser: () => Promise<{ data: { user: null } }>;
    getSession: () => Promise<{ data: { session: null }; error: { name: string } | null }>;
    cookies: { setAll: (cookies: { name: string; value: string; options: object }[]) => void } };
};
hooks.deregister();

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

function callback(params: Record<string, string>) {
  return GET(new Request(origin + "/auth/callback?" + new URLSearchParams(params)));
}

function assertRetry(response: Response, reason: "cancelled" | "failed", next: string) {
  assert.equal(response.status, 303);
  const location = response.headers.get("location");
  assert.ok(location);
  assert.ok(location.startsWith("/login?"));
  const retry = new URL(location, origin);
  assert.equal(retry.searchParams.get("error"), reason);
  assert.equal(retry.searchParams.get("next"), next);
}

test("the callback exchanges the code and redirects to the requested local page", async (t) => {
  const exchange = t.mock.method(callbackAuth, "exchangeCodeForSession");
  const next = "/tracker?status=saved&status=applied";
  const response = await callback({ code: "oauth-code", next });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), next);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments), [["oauth-code"]]);
});

test("the callback sends cancelled sign-ins back to login without exchanging a code", async (t) => {
  const exchange = t.mock.method(callbackAuth, "exchangeCodeForSession");
  const next = "/settings#companies";
  assertRetry(await callback({ error: "access_denied", next }), "cancelled", next);
  assert.equal(exchange.mock.callCount(), 0);
});

test("the callback reports provider errors without exchanging a code", async (t) => {
  const exchange = t.mock.method(callbackAuth, "exchangeCodeForSession");
  const next = "/tracker";
  assertRetry(await callback({ error: "server_error", code: "unused", next }), "failed", next);
  assert.equal(exchange.mock.callCount(), 0);
});

test("the callback reports a failed code exchange", async (t) => {
  const exchange = t.mock.method(callbackAuth, "exchangeCodeForSession", async () => ({
    error: new Error("Invalid code"),
  }));
  const next = "/settings";
  assertRetry(await callback({ code: "bad-code", next }), "failed", next);
  assert.deepEqual(exchange.mock.calls.map(call => call.arguments), [["bad-code"]]);
});

test("the callback falls back to the site's root for an outside redirect target", async (t) => {
  const exchange = t.mock.method(callbackAuth, "exchangeCodeForSession");
  const response = await callback({ code: "oauth-code", next: "https://outside.example/tracker" });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/");
  assert.equal(exchange.mock.callCount(), 1);
});

test("middleware sends signed-out visitors to login with the protected path and query intact", async (t) => {
  const siteOrigin = "https://internships.example.test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.example.test";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  const getUser = t.mock.method(middlewareAuth, "getUser");
  for (const next of ["/tracker?status=saved&status=applied", "/settings/companies"]) {
    const response = await middleware(new NextRequest(siteOrigin + next));
    assert.equal(response.status, 307);
    const location = response.headers.get("location");
    assert.ok(location);
    const redirect = new URL(location);
    assert.equal(redirect.origin, siteOrigin);
    assert.equal(redirect.pathname, "/login");
    assert.equal(redirect.searchParams.get("next"), next);
  }
  assert.equal(getUser.mock.callCount(), 2);
});

test("middleware keeps a visitor on the page when their session couldn't be checked", async t => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.example.test";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  const visit = (name: string) => {
    t.mock.method(middlewareAuth, "getSession", async () => {
      // The SDK clears the cookie whenever a refresh ends without a session.
      middlewareAuth.cookies.setAll([{ name: "sb-supabase-auth-token", value: "", options: { maxAge: 0 } }]);
      return { data: { session: null }, error: { name } };
    });
    return middleware(new NextRequest(origin + "/tracker", { headers: { cookie: "sb-supabase-auth-token=fixture" } }));
  };
  const kept = await visit("AuthRetryableFetchError");
  assert.equal(kept.headers.get("location"), null);
  assert.equal(kept.headers.get("set-cookie"), null);
  assert.match(kept.headers.get("x-middleware-request-cookie") ?? "", /sb-supabase-auth-token=fixture/);
  const rejected = await visit("AuthApiError");
  assert.equal(new URL(rejected.headers.get("location") ?? "").pathname, "/login");
  assert.match(rejected.headers.get("set-cookie") ?? "", /sb-supabase-auth-token=;/);
});

test("crawlers reading robots.txt don't start a session check", () => {
  const pages = new RegExp(`^${config.matcher[0]}$`);
  assert.ok(!pages.test("/robots.txt"));
  assert.ok(pages.test("/tracker"));
});

test("Discord linking returns a fixed Settings result and ignores the next destination", async t => {
  const next = "//outside.example";
  assert.equal((await callback({ link: "discord", error: "access_denied", next })).headers.get("location"), "/settings?discord=cancelled");
  assert.equal((await callback({ link: "discord", error: "provider_error", next })).headers.get("location"), "/settings?discord=failed");
  assert.equal((await callback({ link: "discord", code: "ok", next })).headers.get("location"), "/settings");
  assertRetry(await callback({ link: "other", error: "access_denied", next }), "cancelled", "/");
  t.mock.method(callbackAuth, "exchangeCodeForSession", async () => ({ error: new Error("bad code") }));
  assert.equal((await callback({ link: "discord", code: "bad", next })).headers.get("location"), "/settings?discord=failed");
});

test("a stalled refresh is aborted at the deadline", async t => {
  const url = "https://supabase.example.test";
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    return new Promise<Response>(resolve => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        resolve(Response.json({}, { status: 503 }));
      });
      setTimeout(() => resolve(Response.json({})), 80);
    });
  });
  const refresh = limitRefresh(url, 15);
  await refresh(url + "/auth/v1/token?grant_type=refresh_token", { method: "POST" });
  assert.equal(aborted, true, "the in-flight fetch receives an abort");
  const retry = await refresh(url + "/auth/v1/token?grant_type=refresh_token", { method: "POST" });
  assert.ok(sessionUnavailable({ name: "AuthApiError", code: (await retry.json()).error_code }));
});

test("a stalled page viewer check is temporarily unavailable", async () => {
  const result = await verifyViewer({
    getSession: async () => ({ data: { session: { access_token: "token" } }, error: null }),
    getUser: async () => {
      await new Promise(resolve => setTimeout(resolve, 80));
      return { data: { user: { id: "viewer" } }, error: null };
    },
  }, undefined, 15);
  assert.equal(result.user, null);
  assert.ok(sessionUnavailable(result.error));
});
