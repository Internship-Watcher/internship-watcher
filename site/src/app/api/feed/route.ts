import type { NextRequest } from "next/server";
import { parseFilters } from "@/lib/feed";
import { feedPage, latestPage, visitTime } from "@/lib/feed-server";
import { createClient } from "@/lib/supabase/server";
import { ROLE_ID_LENGTH } from "@/lib/feed-groups";
import { createRateLimiter, rejectIfLimited } from "@/lib/rate-limit";

// Per network address: a campus or office NAT can put many readers behind one IP.
const limiter = createRateLimiter({ limit: 120, windowMs: 60_000 });
const ROLE_ID = new RegExp(`^[\\w-]{${ROLE_ID_LENGTH}}$`);
const MAX_SHOWN = 10_000;

export async function GET(request: NextRequest) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const params = new URL(request.url).searchParams;
  const filters = parseFilters(Object.fromEntries(params));
  const id = params.get("after");
  const firstSeen = params.get("seen");
  if ((id !== null || firstSeen !== null) && (filters.forYou || !id || id.length > 512 || !firstSeen || !Number.isFinite(Date.parse(firstSeen)))) {
    return new Response(null, { status: 400 });
  }
  try {
    const db = await createClient();
    const { data: { user }, error } = await db.auth.getUser();
    if (error && error.name !== "AuthSessionMissingError") throw error;
    const headers = { "Cache-Control": "private, no-store" };
    if (!id || !firstSeen) {
      const visit = request.cookies.get("intrn_lv_s") ?? request.cookies.get("intrn_lv");
      return Response.json(await feedPage(db, filters, user?.id ?? null, visitTime(visit?.value)), { headers });
    }
    const page = await latestPage(db, filters, user?.id ?? null, Date.now(), null, { id, firstSeen });
    if (!page.coverage && (filters.pay || filters.sponsor)) return new Response(null, { status: 503 });
    return Response.json({ rows: page.rows, hasMore: page.hasMore }, { headers });
  } catch {
    return new Response(null, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const filters = parseFilters(Object.fromEntries(new URL(request.url).searchParams));
  const body: { shown?: unknown; before?: unknown } | null = await request.json().catch(() => null);
  const shown = body?.shown, before = body?.before;
  if (filters.forYou || typeof before !== "number" || !Array.isArray(shown) || !shown.length || shown.length > MAX_SHOWN
      || !shown.every((id): id is string => typeof id === "string" && ROLE_ID.test(id))) {
    return new Response(null, { status: 400 });
  }
  try {
    const db = await createClient();
    const { data: { user }, error } = await db.auth.getUser();
    if (error && error.name !== "AuthSessionMissingError") throw error;
    const page = await latestPage(db, filters, user?.id ?? null, Date.now(), null, { shown, before });
    if (!page.coverage && (filters.pay || filters.sponsor)) return new Response(null, { status: 503 });
    return Response.json({ rows: page.rows, hasMore: page.hasMore }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}
