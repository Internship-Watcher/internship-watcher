import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { cache } from "react";
import { cookies } from "next/headers";
import { refuseRefresh, trackRefresh, verifyViewer, viewerDisplay } from "./viewer";
import type { Database } from "@/lib/database.types";

function getSupabaseEnv() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL environment variable.");
  if (!key) throw new Error("Missing NEXT_PUBLIC_SUPABASE_ANON_KEY environment variable.");
  return { url, key };
}

export async function createClient() {
  return (await serverClient()).db;
}

async function serverClient() {
  const cookieStore = await cookies();
  const { url, key } = getSupabaseEnv();
  const refresh = trackRefresh(url);
  const db = createServerClient<Database>(
    url,
    key,
    {
      global: { fetch: refresh.fetch },
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          try { cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); }
          catch { /* Server Components cannot write cookies; middleware refreshes them. */ }
        },
      },
    },
  );
  return { db, refresh };
}

/** For pages and layouts, which can read the session but never refresh it. */
export async function createPageClient() {
  const cookieStore = await cookies();
  const { url, key } = getSupabaseEnv();
  return createServerClient<Database>(url, key, {
    global: { fetch: refuseRefresh(url) },
    cookies: { getAll: () => cookieStore.getAll(), setAll() { /* Only middleware and route handlers write cookies. */ } },
  });
}

// The layout and page share one verification, even when they render concurrently.
export const getPageViewer = cache(async () => {
  const { user, error } = await verifyViewer((await createPageClient()).auth, undefined, 5000);
  return { viewer: user ? viewerDisplay(user) : null, error };
});

// Route handlers can rotate cookies themselves.
export async function createViewerClient() {
  const { db, refresh } = await serverClient();
  return { db, ...await verifyViewer(db.auth, refresh.user) };
}
