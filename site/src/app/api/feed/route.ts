import type { NextRequest } from "next/server";
import { parseFilters } from "@/lib/feed";
import { feedPage, latestPage, visitTime } from "@/lib/feed-server";
import { createClient } from "@/lib/supabase/server";
import { ROLE_ID_LENGTH } from "@/lib/feed-groups";
import { MAX_SHOWN_ROLES, ROLE_CURSOR_OPENING_LIMIT, type RoleCursor, type RolePageRequest } from "@/lib/feed-pagination";
import { createRateLimiter, rejectIfLimited } from "@/lib/rate-limit";
import { readBounded } from "@/lib/analytics-collect";

// Per network address: a campus or office NAT can put many readers behind one IP.
const limiter = createRateLimiter({ limit: 120, windowMs: 60_000 });
// The largest request, MAX_SHOWN_ROLES role IDs, is under 200 KB.
const MAX_BODY_BYTES = 384 * 1024;
const ROLE_ID = new RegExp(`^[\\w-]{${ROLE_ID_LENGTH}}$`);

function isRoleCursor(raw: unknown): raw is RoleCursor {
  if (!raw || typeof raw !== "object") return false;
  const { roleId, id, firstSeen } = raw as Partial<RoleCursor>;
  return typeof roleId === "string" && ROLE_ID.test(roleId) && typeof id === "string" && id.length > 0 && id.length <= ROLE_CURSOR_OPENING_LIMIT
    && typeof firstSeen === "string" && firstSeen.length <= 64 && Number.isFinite(Date.parse(firstSeen));
}

export async function GET(request: NextRequest) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const params = new URL(request.url).searchParams;
  const filters = parseFilters(params);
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
  const filters = parseFilters(new URL(request.url).searchParams);
  const text = await readBounded(request, MAX_BODY_BYTES).catch(() => "");
  if (text === null) return new Response(null, { status: 413 });
  let body: { shown?: unknown; before?: unknown; cursor?: unknown } | null = null;
  try { body = JSON.parse(text); } catch { /* Not JSON: rejected below. */ }
  const { shown, before, cursor } = body ?? {};
  if (filters.forYou || typeof before !== "number" || !Number.isSafeInteger(before) || before <= 0) {
    return new Response(null, { status: 400 });
  }
  let after: RolePageRequest;
  if (shown === undefined && isRoleCursor(cursor)) {
    after = { before, cursor };
  } else if (cursor === undefined && Array.isArray(shown) && shown.length > 0 && shown.length <= MAX_SHOWN_ROLES
    && shown.every((id): id is string => typeof id === "string" && ROLE_ID.test(id))) {
    after = { before, shown };
  } else {
    return new Response(null, { status: 400 });
  }
  try {
    const db = await createClient();
    const { data: { user }, error } = await db.auth.getUser();
    if (error && error.name !== "AuthSessionMissingError") throw error;
    const page = await latestPage(db, filters, user?.id ?? null, Date.now(), null, after);
    if (!page.coverage && (filters.pay || filters.sponsor)) return new Response(null, { status: 503 });
    return Response.json({ rows: page.rows, hasMore: page.hasMore, cursor: page.cursor }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}
