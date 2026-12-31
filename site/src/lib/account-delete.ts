import { readBounded } from "./analytics-collect.ts";
import { createRateLimiter } from "./rate-limit.ts";

const MAX_BODY_BYTES = 1024;
const limitAccountDeletes = createRateLimiter({ limit: 3, windowMs: 60_000 });

export type AccountDeleteDeps = {
  getUser: () => Promise<{ data: { user: { id: string } | null }; error: { status?: number } | null }>;
  limit?: (userId: string) => number;
  deleteUser: (userId: string, key: string, softDelete: false) => Promise<{ error: { code?: string } | null }>;
  clearSession: () => Promise<void>;
};

export function isSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;

  const url = new URL(request.url);
  // The deployment proxy sets the public host and scheme when forwarding the request.
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
  if (!host || /[/\\?#@,\s]/.test(host) || !["http", "https"].includes(protocol)) return false;
  return origin === URL.parse(`${protocol}://${host}`)?.origin;
}

function reply(status: number, retryAfter?: number) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  return new Response(null, { status, headers });
}

export async function deleteAccount(request: Request, key: string | undefined, deps: AccountDeleteDeps): Promise<Response> {
  if (!isSameOrigin(request)) return reply(403);

  let body: { confirm?: unknown; userId?: unknown } | null;
  try {
    const text = await readBounded(request, MAX_BODY_BYTES);
    if (text === null) return reply(413);
    body = JSON.parse(text);
  } catch {
    return reply(400);
  }
  if (body?.confirm !== "DELETE" || typeof body.userId !== "string" || !body.userId.trim()) return reply(400);

  try {
    const { data: { user }, error } = await deps.getUser();
    if (error && (!error.status || error.status === 429 || error.status >= 500)) return reply(502);
    if (error || !user) return reply(401);
    if (user.id !== body.userId) return reply(409);

    const retryAfter = (deps.limit ?? limitAccountDeletes)(user.id);
    if (retryAfter) return reply(429, retryAfter);
    if (!key) return reply(503);

    const { error: deleteError } = await deps.deleteUser(user.id, key, false);
    if (deleteError && deleteError.code !== "user_not_found") return reply(502);
    // The account is gone either way, and its session no longer verifies.
    await deps.clearSession().catch(() => {});
    return reply(204);
  } catch {
    return reply(502);
  }
}
