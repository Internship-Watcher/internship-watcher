import { test } from "node:test";
import assert from "node:assert/strict";
import { alertRequests } from "./alert-requests.ts";
import { defaultChannel } from "./alerts.ts";

function setup(fail?: string) {
  const calls: [string, Record<string, unknown>][] = [];
  const held: (() => void)[] = [];
  let holding = false, switched = 0;
  const db = { rpc: async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    if (holding) await new Promise<void>(resolve => { held.push(resolve); });
    return fail ? { data: null, error: { message: fail } } : { data: name, error: null };
  } };
  const requests = alertRequests("user-a", db, { timezone: () => "UTC", onSwitched: () => { switched++; } });
  const settle = async () => {
    holding = false;
    held.splice(0).forEach(release => release());
    await new Promise(resolve => setImmediate(resolve));
  };
  return { requests, calls, hold: () => { holding = true; }, settle, switched: () => switched };
}
const enabled = (calls: [string, Record<string, unknown>][]) => calls.map(call => call[1].p_enabled);
const discord = defaultChannel("discord");

test("every call names the account the page was rendered for", async () => {
  const { requests, calls } = setup();
  await requests.load();
  await requests.save(discord, true);
  await requests.off(discord);
  await requests.test("phone");
  await requests.db.rpc("remove_alert_device", { p_user: "user-a", p_id: "d1" });
  assert.equal(calls.length, 5);
  for (const [name, args] of calls) assert.equal(args.p_user, "user-a", name);
});

test("only Turn on sends true and only Turn off sends false; a schedule edit sends null", async () => {
  const { requests, calls } = setup();
  await requests.save(discord, true);
  await requests.save({ ...discord, status: "active", quietStart: 1 }, null);
  await requests.save({ ...discord, status: "paused" }, null);
  await requests.off(discord);
  assert.deepEqual(enabled(calls), [true, null, null, false]);
});

test("once another account is signed in, nothing more is sent", async () => {
  const { requests, calls, switched } = setup("alert_account_changed");
  assert.ok("error" in (await requests.save(discord, null))!);
  await requests.save(discord, true);
  await requests.off(discord);
  await assert.rejects(requests.load());
  assert.equal(calls.length, 1);
  assert.equal(switched(), 1);
});

test("a schedule edit made while Turn on is waiting doesn't drop it", async () => {
  const { requests, calls, hold, settle } = setup();
  hold();
  const first = requests.save(discord, null);
  await new Promise(resolve => setImmediate(resolve));
  const on = requests.save(discord, true);
  const edit = requests.save(discord, null);
  await settle();
  await Promise.all([first, on, edit]);
  assert.deepEqual(enabled(calls), [null, true, null]);
});

test("Turn off beats a waiting Turn on while a save is in flight", async () => {
  const { requests, calls, hold, settle } = setup();
  hold();
  const first = requests.save(discord, null);
  await new Promise(resolve => setImmediate(resolve));
  const on = requests.save(discord, true);
  const off = requests.off(discord);
  await settle();
  assert.equal(await on, null);
  await Promise.all([first, off]);
  await settle();
  assert.deepEqual(enabled(calls), [null, false]);
});

test("Turn off invalidates a Turn on still registering a phone", async () => {
  const { requests, calls } = setup();
  let finishRegistration!: (added: boolean) => void;
  const registration = new Promise<boolean>(resolve => { finishRegistration = resolve; });
  const phone = defaultChannel("phone");
  const enable = requests.save(phone, true, () => registration);
  await requests.off(phone);
  finishRegistration(true);
  assert.equal(await enable, null);
  assert.deepEqual(enabled(calls), [false]);
});

test("a timed-out Turn on carries the revision from before Turn off", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let revision = 7;
  let active = false;
  let finishEnable!: () => void;
  const requests = alertRequests("user-a", { rpc: async (_name, args) => {
    if (args?.p_enabled === true) {
      await new Promise<void>(resolve => { finishEnable = resolve; });
      if (args.p_consent_revision === undefined || args.p_consent_revision === revision) active = true;
    } else {
      revision++;
      active = false;
    }
    return { data: null, error: null };
  } }, { timezone: () => "UTC", onSwitched: () => {} });
  const enabling = requests.save({ ...discord, consentRevision: 7 }, true);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  assert.ok("error" in (await enabling)!);
  await requests.off(discord);
  finishEnable();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active, false);
});
