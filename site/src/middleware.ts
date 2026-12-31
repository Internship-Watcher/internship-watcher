import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import type { Database } from "@/lib/database.types";
import { hasSessionCookie, limitRefresh, sessionCookieName, sessionUnavailable } from "./lib/supabase/viewer.ts";

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const protectedPage = ["/tracker", "/settings"].some(path => pathname === path || pathname.startsWith(path + "/"));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  const hasCookie = hasSessionCookie(request.cookies.getAll(), sessionCookieName(url));
  if (!hasCookie && !protectedPage) return NextResponse.next({ request });

  const pending = new Map<string, { name: string; value: string; options: CookieOptions }>();
  const supabase = createServerClient<Database>(url, key, {
    global: { fetch: limitRefresh(url) },
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(cookiesToSet) {
        for (const cookie of cookiesToSet) pending.set(cookie.name, cookie);
      },
    },
  });
  let response;
  if (hasCookie) {
    // This only refreshes an expired session. The page verifies whose it is.
    const { data: { session }, error } = await supabase.auth.getSession();
    // If the refresh couldn't reach Supabase, keep the cookies the SDK would clear. The page offers a retry.
    if (sessionUnavailable(error)) pending.clear();
    else if (!session && protectedPage) response = loginRedirect(request);
  } else {
    // Supabase returns AuthSessionMissingError without an Auth HTTP request.
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) response = loginRedirect(request);
  }

  // Built after the refresh, so the page reads the new cookies.
  for (const { name, value } of pending.values()) request.cookies.set(name, value);
  response ??= NextResponse.next({ request });
  for (const { name, value, options } of pending.values()) response.cookies.set(name, value, options);
  if (pending.size) response.headers.set("Cache-Control", "private, no-store");
  return response;
}

function loginRedirect(request: NextRequest) {
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  url.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!api/|auth/|_next/|companies/|company-icons/|icons/|favicon.ico|icon.svg|apple-icon|sw.js|robots.txt|manifest.webmanifest|opengraph-image).*)"],
};
