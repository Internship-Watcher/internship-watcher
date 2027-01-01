import { createECDH } from "node:crypto";
import type { Device, Guard, PhonePayload, Result } from "./types.ts";

const HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const TTL = 3600;

export function allowedPushEndpoint(endpoint: string): boolean {
  // Check the raw authority too: URL normalizes an explicit :443 and empty userinfo away.
  if (/[\s\p{Cc}\\#]/u.test(endpoint)) return false;
  const host = /^https:\/\/([a-z\d.-]+)(?=\/|\?|$)/i.exec(endpoint)?.[1]?.toLowerCase();
  if (!host) return false;
  return HOSTS.has(host) || /^[a-z\d-]+(?:\.[a-z\d-]+)*\.(?:push\.apple\.com|notify\.windows\.com)$/.test(host);
}

/** A wrong key pair fails every phone alert, so it is checked before any job is claimed for one. */
export function validPhoneKeys(publicKey = "", privateKey = "", subject = ""): boolean {
  if (!/^[\w-]{87}$/.test(publicKey) || !/^[\w-]{43}$/.test(privateKey) || !/^(?:mailto:.+@|https:\/\/).+/.test(subject)) return false;
  try {
    const keys = createECDH("prime256v1");
    keys.setPrivateKey(privateKey, "base64url");
    return keys.getPublicKey("base64url") === publicKey;
  } catch {
    return false;
  }
}

export type PushRequest = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: { TTL: number; topic: string },
) => { method: string; headers: HeadersInit; body: BodyInit | null };

export function makePush(prepare: PushRequest, fetcher = fetch) {
  return async (device: Device, payload: PhonePayload, before: Guard, nonce: string): Promise<Result | null> => {
    if (!allowedPushEndpoint(device.endpoint)) {
      return await before() ? { outcome: "failed", code: "push_host" } : null;
    }

    let request;
    try {
      request = prepare(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        // A shared topic or tag would let a new alert replace one nobody has seen yet.
        JSON.stringify({ ...payload, tag: nonce }), { TTL, topic: nonce },
      );
    } catch {
      return await before() ? { outcome: "failed", code: "push_payload" } : null;
    }

    if (!await before()) return null;
    let response;
    try {
      response = await fetcher(device.endpoint, { ...request, redirect: "manual", signal: AbortSignal.timeout(8_000) });
    } catch {
      return { outcome: "uncertain", code: "push_transport" };
    }
    await response.body?.cancel().catch(() => {});
    if (response.ok) return { outcome: "sent", code: "push_sent" };
    if (response.status === 404 || response.status === 410) return { outcome: "device_gone", code: `push_${response.status}` };
    if (response.status === 429) {
      const raw = response.headers.get("Retry-After");
      const seconds = Number(raw);
      const delay = raw && !Number.isFinite(seconds) ? Math.ceil((Date.parse(raw) - Date.now()) / 1000) : seconds;
      return { outcome: "retry", code: "push_429", retryAfterSeconds: Number.isFinite(delay) && delay > 0 ? delay : 60 };
    }
    // Refused before reaching the phone: a wrong key, or an address made with an earlier one.
    if ([400, 401, 403].includes(response.status)) return { outcome: "retry", code: "push_refused", retryAfterSeconds: 3600 };
    if (response.status >= 500) return { outcome: "uncertain", code: "push_5xx" };
    return { outcome: "failed", code: response.status < 400 ? "push_redirect" : "push_rejected" };
  };
}
