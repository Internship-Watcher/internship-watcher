import { alertMatcher } from "@/lib/alert-match";
import { countRecentMatches } from "@/lib/alerts";
import { userCompanies } from "@/lib/feed-server";
import { publicFeed } from "@/lib/public-feed";
import { createRateLimiter } from "@/lib/rate-limit";
import { createViewerClient } from "@/lib/supabase/server";

const limit = createRateLimiter({ limit: 30, windowMs: 60_000 });
const headers = { "Cache-Control": "private, no-store" };

/** How many roles from the last 7 days the signed-in person's filters would have sent. */
export async function GET(request: Request) {
  const { db, user, error: authError } = await createViewerClient();
  if (authError && authError.name !== "AuthSessionMissingError") return new Response(null, { status: 502, headers });
  if (!user) return new Response(null, { status: 401, headers });
  if (new URL(request.url).searchParams.get("viewer") !== user.id) return new Response(null, { status: 409, headers });
  if (limit(user.id)) return new Response(null, { status: 429, headers });
  try {
    const [{ data, error }, companies, snapshot] = await Promise.all([
      db.from("user_preferences").select("roles,locations,terms,exclude_roles,categories,keep_unknown_terms,only_top_companies")
        .eq("user_id", user.id).single(),
      userCompanies(db, user.id),
      publicFeed(),
    ]);
    if (error) throw error;
    const prefs = {
      roles: data.roles, locations: data.locations, terms: data.terms, excludeRoles: data.exclude_roles,
      categories: data.categories, keepUnknownTerms: data.keep_unknown_terms,
    };
    const counts = countRecentMatches(snapshot.jobs, alertMatcher(prefs), companies, data.only_top_companies, Date.now());
    return Response.json(counts, { headers });
  } catch (error) {
    console.error("Failed to preview alerts", error);
    return new Response(null, { status: 502, headers });
  }
}
