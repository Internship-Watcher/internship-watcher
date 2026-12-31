// Server side of a phone whose push address changed while no page was open.
import { isSameOrigin } from "./account-delete.ts";
import { parseAlertSettings } from "./alerts.ts";
import { readBounded } from "./analytics-collect.ts";
import { endpointHash, type AlertDb } from "./push.ts";

const MAX_BODY_BYTES = 8192;

export type DeviceDeps = { signedIn: () => Promise<boolean>; db: AlertDb };

const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export async function replaceDevice(request: Request, { signedIn, db }: DeviceDeps): Promise<Response> {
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

  const call = async (name: string, args?: Record<string, unknown>) => {
    const { data, error } = await db.rpc(name, args);
    if (error) throw error;
    return data;
  };
  try {
    if (!await signedIn()) return reply(401);
    const hash = await endpointHash(oldEndpoint);
    const old = parseAlertSettings(await call("get_alert_settings"))?.devices.find(device => device.endpointHash === hash);
    // Only a phone they already have is replaced; this route never adds one.
    if (!old) return reply(204);
    await call("add_alert_device", { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_label: old.label });
    await call("remove_alert_device", { p_id: old.id });
    return reply(204);
  } catch {
    return reply(502);
  }
}
