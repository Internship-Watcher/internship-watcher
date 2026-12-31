// Server side of a phone whose push address changed while no page was open.
import { isSameOrigin } from "./account-delete.ts";
import { readBounded } from "./analytics-collect.ts";
import { endpointHash, type AlertDb } from "./push.ts";

const MAX_BODY_BYTES = 8192;

export type DeviceDeps = { userId: () => Promise<string | null>; db: AlertDb };

const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export async function replaceDevice(request: Request, { userId, db }: DeviceDeps): Promise<Response> {
  if (!isSameOrigin(request)) return reply(403);
  let body: Record<string, unknown>;
  try {
    const text = await readBounded(request, MAX_BODY_BYTES);
    if (text === null) return reply(413);
    body = JSON.parse(text);
  } catch {
    return reply(400);
  }
  const { oldEndpoint, endpoint, p256dh, auth } = body ?? {};
  if (typeof oldEndpoint !== "string" || typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") return reply(400);

  try {
    const user = await userId();
    if (!user) return reply(401);
    // Only a phone they already have is changed; the database never adds one here.
    const { error } = await db.rpc("replace_alert_device", {
      p_user: user, p_old_hash: await endpointHash(oldEndpoint), p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth,
    });
    return reply(error ? 502 : 204);
  } catch {
    return reply(502);
  }
}
