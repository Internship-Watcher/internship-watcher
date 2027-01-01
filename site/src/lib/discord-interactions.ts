// Discord's button clicks. Nothing in a request is trusted until its signature checks out.
import { createPublicKey, verify } from "node:crypto";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_AGE_SECONDS = 5 * 60;
// DER wrapper that turns a raw Ed25519 public key into the form Node reads.
const SPKI_PREFIX = "302a300506032b6570032100";
const ONLY_YOU = 64;

export type InteractionDeps = {
  now: () => number;
  /** Returns the new status, "unknown_user", or "other_account" if the message was for another account. */
  act: (discordUserId: string, action: "pause_week" | "stop", interactionId: string, account: string) => Promise<string>;
};

// The action, then which account the message was for (see accountRef in sender/render.ts).
const BUTTON = /^alerts:(pause_week|stop):([0-9a-f]{32})$/;
const DONE = {
  pause_week: "Paused for a week. Alerts restart after that, without sending what you missed.",
  stop: "Discord alerts are off. Turn them back on any time in Settings on the site.",
} as const;

async function readBytes(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
}

function signed(publicKey: string, signature: string, timestamp: string, body: Buffer) {
  if (!/^[0-9a-f]{64}$/i.test(publicKey) || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const key = createPublicKey({ key: Buffer.from(SPKI_PREFIX + publicKey, "hex"), format: "der", type: "spki" });
  return verify(null, Buffer.concat([Buffer.from(timestamp), body]), key, Buffer.from(signature, "hex"));
}

const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const privately = (content: string) => answer({ type: 4, data: { content, flags: ONLY_YOU, allowed_mentions: { parse: [] } } });

export async function handleInteraction(request: Request, publicKey: string | undefined, deps: InteractionDeps): Promise<Response> {
  if (!publicKey) return answer({ error: "not configured" }, 503);
  const body = await readBytes(request);
  if (!body) return answer({ error: "too large" }, 413);
  const timestamp = request.headers.get("x-signature-timestamp") ?? "";
  const age = Math.abs(deps.now() / 1000 - Number(timestamp));
  if (!/^\d+$/.test(timestamp) || !(age <= MAX_AGE_SECONDS) || !signed(publicKey, request.headers.get("x-signature-ed25519") ?? "", timestamp, body)) {
    return answer({ error: "bad signature" }, 401);
  }

  type Click = { id?: unknown; type?: number; data?: { custom_id?: string }; user?: { id?: unknown }; member?: { user?: { id?: unknown } } };
  let click: Click | null;
  try { click = JSON.parse(body.toString("utf8")); } catch { return answer({ error: "bad body" }, 400); }
  if (click?.type === 1) return answer({ type: 1 });

  const button = click?.type === 3 ? BUTTON.exec(String(click.data?.custom_id)) : null;
  const userId = click?.member?.user?.id ?? click?.user?.id;
  const interactionId = click?.id;
  if (typeof interactionId !== "string" || !/^\d{5,25}$/.test(interactionId) || !button || typeof userId !== "string" || !/^\d{5,25}$/.test(userId)) {
    return privately("That button doesn’t work here. Change your alerts in Settings on the site.");
  }
  const action = button[1] as keyof typeof DONE;
  try {
    const status = await deps.act(userId, action, interactionId, button[2]);
    if (status === "duplicate") return answer({ type: 6 });
    if (status === "unknown_user") return privately("We couldn’t find an account for your Discord. Check Settings on the site.");
    if (status === "other_account") {
      return privately("This message is from a different account than the one your Discord is linked to now, so nothing changed. Check Settings on the site.");
    }
    if (action === "pause_week" && status !== "paused") {
      return privately(status === "pending" ? "Alerts are still waiting for confirmation, so nothing was paused."
        : status === "off" ? "Discord alerts are already off."
        : "Nothing was paused. Check your alerts in Settings on the site.");
    }
    return privately(DONE[action]);
  } catch {
    return privately("That didn’t work. Try again, or change your alerts in Settings on the site.");
  }
}
