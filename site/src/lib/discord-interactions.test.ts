import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { handleInteraction, type InteractionDeps } from "./discord-interactions.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const REF = "0123456789abcdef0123456789abcdef";
const STOP = "alerts:stop:" + REF, PAUSE = "alerts:pause_week:" + REF;
const now = Date.parse("2026-12-30T12:00:00Z");

function request(body: unknown, { at = now, tamper = false, signature }: { at?: number; tamper?: boolean; signature?: string } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = String(Math.floor(at / 1000));
  return new Request("https://intrn.test/api/discord/interactions", {
    method: "POST",
    headers: {
      "x-signature-ed25519": signature ?? sign(null, Buffer.from(timestamp + text), privateKey).toString("hex"),
      "x-signature-timestamp": timestamp,
    },
    body: tamper ? text + " " : text,
  });
}

function deps(status = "paused") {
  const actions: [string, string, string][] = [];
  const value: InteractionDeps = { now: () => now, act: async (id, action, _interaction, account) => { actions.push([id, action, account]); return status; } };
  return { value, actions };
}

const click = (custom_id: string, extra: object = { user: { id: "123456789012345678" } }) => ({ type: 3, id: "123456789012345679", data: { custom_id }, ...extra });

test("Discord's ping is answered", async () => {
  const response = await handleInteraction(request({ type: 1 }), KEY, deps().value);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: 1 });
});

test("a missing key turns the route off", async () => {
  assert.equal((await handleInteraction(request({ type: 1 }), undefined, deps().value)).status, 503);
});

test("bad signatures, changed bodies and old timestamps are refused before anything runs", async () => {
  const { value, actions } = deps();
  for (const bad of [
    request(click(STOP), { tamper: true }),
    request(click(STOP), { signature: "00".repeat(64) }),
    request(click(STOP), { signature: "nonsense" }),
    request(click(STOP), { at: now - 6 * 60_000 }),
    request(click(STOP), { at: now + 6 * 60_000 }),
  ]) assert.equal((await handleInteraction(bad, KEY, value)).status, 401);
  assert.deepEqual(actions, []);
});

test("an oversized body is refused", async () => {
  assert.equal((await handleInteraction(request(" ".repeat(70_000)), KEY, deps().value)).status, 413);
});

test("the two buttons act on the signed user and reply only to them", async () => {
  const { value, actions } = deps();
  for (const body of [click(PAUSE), click(STOP, { member: { user: { id: "987654321098765432" } } })]) {
    const reply = await (await handleInteraction(request(body), KEY, value)).json() as { type: number; data: { flags: number; content: string } };
    assert.equal(reply.type, 4);
    assert.equal(reply.data.flags, 64);
    assert.ok(reply.data.content);
  }
  assert.deepEqual(actions, [["123456789012345678", "pause_week", REF], ["987654321098765432", "stop", REF]]);
});

test("Pause only says paused when something was paused", async () => {
  const say = async (status: string) => ((await (await handleInteraction(request(click(PAUSE)), KEY, deps(status).value)).json()) as
    { data: { content: string } }).data.content;
  assert.match(await say("paused"), /^Paused for a week/);
  assert.match(await say("pending"), /waiting for confirmation/);
  assert.match(await say("off"), /already off/);
  for (const status of ["pending", "off", "active"]) assert.doesNotMatch(await say(status), /^Paused/);
});

test("unknown buttons, unknown people and database failures get a private reply", async () => {
  const content = async (body: unknown, value: InteractionDeps) => {
    const reply = await (await handleInteraction(request(body), KEY, value)).json() as { data: { flags: number; content: string } };
    assert.equal(reply.data.flags, 64);
    return reply.data.content;
  };
  const { value, actions } = deps("unknown_user");
  for (const unknown of ["alerts:delete_everything", "alerts:delete_everything:" + REF, "alerts:stop", "alerts:stop:short", STOP + "0"]) {
    assert.match(await content(click(unknown), value), /settings/i);
  }
  assert.match(await content(click(STOP, {}), value), /settings/i);
  assert.deepEqual(actions, []);
  assert.match(await content(click(STOP), value), /couldn’t find/i);
  const other = await content(click(PAUSE), deps("other_account").value);
  assert.match(other, /different account/i);
  assert.match(other, /settings/i);
  assert.match(await content(click(STOP), { now: () => now, act: async () => { throw new Error("down"); } }), /didn’t work/i);
});

test("signed clicks pass their interaction ID through to the transactional action", async () => {
  const body = { ...click(STOP), id: "987654321234567890" };
  const applied = new Set<string>();
  let stops = 0;
  const value = { now: () => now, act: async (_user: string, _action: string, id?: string) => {
    if (id && applied.has(id)) return "duplicate";
    stops++;
    if (id) applied.add(id);
    return "off";
  } };
  await handleInteraction(request(body), KEY, value);
  assert.deepEqual(await (await handleInteraction(request(body), KEY, value)).json(), { type: 6 });
  assert.deepEqual([...applied], [body.id]);
  assert.equal(stops, 1);
});
