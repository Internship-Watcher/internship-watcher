import type { DiscordPayload, Guard, Result } from "./types.ts";

const API = "https://discord.com/api/v10";
const PAUSE_OPENS = 600_000;
const SPACING = 210;
// Discord flags bots that message many new people quickly, and does not publish the limit.
const NEW_PERSON_SPACING = 2_000;
// Its spam flag. Discord leaves this code out of its public list.
const BOT_FLAGGED = 20026;
const MAX_BUCKET_WAIT = 5_000;

type Runtime = { fetch?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void> };
type Reply = { result: Result | null; data?: { id?: unknown; code?: unknown; global?: unknown; retry_after?: unknown } };

function delaySeconds(seconds: unknown, fallback: number): number {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : fallback;
}

export function makeDiscord(token: string, runtime: Runtime = {}) {
  const fetcher = runtime.fetch ?? fetch;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const buckets = new Map<string, string>();
  const resetAt = new Map<string, number>();
  const deferred = new Map<string, number>();
  let nextRequest = 0;
  let nextNewPerson = 0;
  let openingsPausedUntil = 0;
  let globalUntil = 0;
  let invalid = 0;

  async function request(route: string, major: string, path: string, payload: object, before: Guard,
    newPerson = false): Promise<Reply> {
    const majorBucket = (bucket: string) => bucket + ":" + major;
    const key = majorBucket(buckets.get(route) ?? route);
    const deferredUntil = deferred.get(key) ?? 0;
    const waitUntil = resetAt.get(key) ?? 0;
    const deferUntil = Math.max(
      globalUntil, deferredUntil, route === "open" ? openingsPausedUntil : 0,
      waitUntil - now() > MAX_BUCKET_WAIT ? waitUntil : 0,
    );
    if (invalid > 10 || deferUntil > now()) {
      if (!await before()) return { result: null };
      return { result: { outcome: "retry", code: "discord_deferred",
        retryAfterSeconds: delaySeconds((deferUntil - now()) / 1000, 60), stop: globalUntil > now() || invalid > 10 } };
    }
    const wait = Math.max(waitUntil, nextRequest, newPerson ? nextNewPerson : 0) - now();
    if (wait > 0) await sleep(wait);
    if (!await before()) return { result: null };

    let response;
    nextRequest = now() + SPACING;
    if (newPerson) nextNewPerson = now() + NEW_PERSON_SPACING;
    try {
      response = await fetcher(API + path, {
        method: "POST",
        headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
        body: JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return { result: { outcome: "uncertain", code: "discord_transport" } };
    }

    const header = response.headers.get("X-RateLimit-Bucket");
    if (header) buckets.set(route, header);
    const bucket = header ? majorBucket(header) : key;
    if (response.headers.get("X-RateLimit-Remaining") === "0") {
      const seconds = Number(response.headers.get("X-RateLimit-Reset-After"));
      if (Number.isFinite(seconds) && seconds > 0) resetAt.set(bucket, now() + Math.ceil(seconds * 1000));
    }
    const needsBody = !response.ok || route === "open";
    const json: unknown = needsBody ? await response.json().catch(() => null) : null;
    if (!needsBody) await response.body?.cancel().catch(() => {});
    const data = json !== null && typeof json === "object" ? json as Reply["data"] : undefined;
    const status = response.status;
    const scope = response.headers.get("X-RateLimit-Scope");
    const recipientRejected = data?.code === 50007 || data?.code === 50278;
    if (status === 401 || (status === 403 && !recipientRejected) || (status === 429 && scope !== "shared")) invalid++;
    const stop = invalid > 10;

    if (response.ok) return { result: { outcome: "sent", code: "discord_sent" }, data };
    // Trying anyone else could make the flag worse, so everything stops until a person turns sending back on.
    if (data?.code === BOT_FLAGGED) return { result: {
      outcome: "retry", code: "discord_20026", retryAfterSeconds: 3_600, stop: true, pause: "bot_flagged",
    } };
    if (status === 401) return { result: {
      outcome: "retry", code: "discord_401", retryAfterSeconds: 60, stop: true, pause: "token_invalid",
    } };
    if (status === 429) {
      const retryAfterSeconds = delaySeconds(data?.retry_after ?? response.headers.get("Retry-After"), 60);
      const global = data?.global === true || scope === "global" || response.headers.get("X-RateLimit-Global") === "true";
      deferred.set(bucket, now() + retryAfterSeconds * 1000);
      if (global) globalUntil = now() + retryAfterSeconds * 1000;
      return { result: { outcome: "retry", code: global ? "discord_global_429" : "discord_429",
        retryAfterSeconds, stop: global || stop } };
    }
    switch (data?.code) {
      case 50007: return { result: { outcome: "user_blocked", code: "discord_50007", stop } };
      case 50278: return { result: { outcome: "not_in_server", code: "discord_50278", stop } };
      case 10013: return { result: { outcome: "user_blocked", code: "discord_10013", stop } };
      case 10003: return { result: { outcome: "channel_gone", code: "discord_10003", stop } };
      case 40003:
        openingsPausedUntil = now() + PAUSE_OPENS;
        return { result: { outcome: "retry", code: "discord_40003", retryAfterSeconds: 600, stop } };
    }
    if (status >= 500) return { result: { outcome: "uncertain", code: "discord_5xx" } };
    return { result: { outcome: "failed", code: "discord_rejected", stop } };
  }

  return {
    /** `newPerson` is someone the bot may never have messaged. Those are spaced further apart. */
    async open(recipient: string, before: Guard = async () => true, newPerson = false) {
      if (!validId(recipient)) {
        return { result: await before() ? { outcome: "failed", code: "discord_bad_recipient" } as Result : null };
      }
      const reply = await request("open", "", "/users/@me/channels", { recipient_id: recipient }, before, newPerson);
      if (reply.result?.outcome !== "sent") return reply;
      const id = reply.data?.id;
      if (typeof id === "string" && validId(id)) return { channelId: id, result: null };
      return { result: { outcome: "retry", code: "discord_open_response", retryAfterSeconds: 60 } as Result };
    },
    async send(channel: string, payload: DiscordPayload, nonce: string, before: Guard): Promise<Result | null> {
      if (!validId(channel) || typeof nonce !== "string" || !nonce.length || nonce.length > 25) {
        return await before() ? { outcome: "failed", code: "discord_invalid_delivery" } : null;
      }
      return (await request("message", channel, `/channels/${channel}/messages`,
        { ...payload, nonce, enforce_nonce: true }, before)).result;
    },
  };
}

function validId(value: string): boolean {
  return /^\d{1,20}$/.test(value);
}
