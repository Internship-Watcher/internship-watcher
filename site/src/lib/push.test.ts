import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { applicationServerKey, deviceLabel, endpointHash, forgetThisDevice, phonePlatform, registerDevice, syncDevice, type PushEnv } from "./push.ts";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";

function fakes(options: { subscribed?: string; devices?: { id: string; endpointHash: string }[]; failRpc?: string; permission?: NotificationPermission; conflicts?: number; gone?: boolean; stuck?: boolean } = {}) {
  let conflicts = options.conflicts ?? 0;
  const calls: [string, unknown][] = [];
  const store = new Map<string, string>();
  const flag = { signedOut: false };
  let subscription: ReturnType<typeof make> | null = options.subscribed ? make(options.subscribed) : null;
  function make(endpoint: string) {
    return {
      endpoint,
      toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: async () => {
        calls.push(["unsubscribe", endpoint]);
        if (options.stuck) throw new Error("offline");
        subscription = null;
        return true;
      },
    };
  }
  const env: PushEnv = {
    registration: async () => ({ pushManager: {
      getSubscription: async () => subscription,
      subscribe: async () => (subscription = make(ENDPOINT)),
    } }),
    permission: () => options.permission ?? "granted",
    requestPermission: async () => { calls.push(["ask", null]); return options.permission ?? "granted"; },
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); } },
    signedOut: { set: async value => { flag.signedOut = value; } },
    userAgent: ANDROID,
  };
  const db = { rpc: async (name: string, args?: unknown) => {
    calls.push([name, args]);
    if (name === options.failRpc) return { data: null, error: { message: "boom" } };
    if (name === "add_alert_device" && conflicts-- > 0) return { data: null, error: { message: "alert_device_conflict" } };
    if (name === "remove_alert_device") return { data: true, error: null };
    if (name === "replace_alert_device") return { data: !options.gone, error: null };
    return { data: name === "get_alert_settings" ? { discordLinked: false, channels: [], devices: options.devices ?? [] } : "new-id", error: null };
  } };
  return { env, db, calls, store, flag, current: () => subscription?.endpoint ?? null };
}

test("iPhone, Android and everything else are told apart", () => {
  assert.equal(phonePlatform(IPHONE, 5), "ios");
  assert.equal(phonePlatform(ANDROID, 5), "android");
  assert.equal(phonePlatform(MAC, 5), "ios", "an iPad asking for the desktop site");
  assert.equal(phonePlatform(MAC, 0), "other");
  assert.equal(deviceLabel(IPHONE), "iPhone");
  assert.equal(deviceLabel(ANDROID), "Android (Chrome)");
});

test("endpoint hashes match the database's lowercase hex sha256", async () => {
  assert.equal(await endpointHash(ENDPOINT), createHash("sha256").update(ENDPOINT).digest("hex"));
});

test("the public key is decoded from URL-safe base64", () => {
  assert.deepEqual([...applicationServerKey("-_8A")], [251, 255, 0]);
});

test("adding a phone asks first, then saves the subscription", async () => {
  const { env, db, calls, store } = fakes();
  assert.equal(await registerDevice(db, env, "user-1", "-_8A"), "added");
  assert.deepEqual(calls.map(call => call[0]), ["ask", "add_alert_device"]);
  assert.deepEqual(calls[1][1], { p_user: "user-1", p_endpoint: ENDPOINT, p_p256dh: "p", p_auth: "a", p_label: "Android (Chrome)" });
  assert.equal(JSON.parse(store.get("intrn:push:v1")!).userId, "user-1");
});

test("a refused permission saves nothing", async () => {
  const { env, db, calls } = fakes({ permission: "denied" });
  assert.equal(await registerDevice(db, env, "user-1", "-_8A"), "denied");
  assert.deepEqual(calls.map(call => call[0]), ["ask"]);
});

test("signing out unsubscribes this browser and removes only this device", async () => {
  const hash = await endpointHash(ENDPOINT);
  const { env, db, calls, current } = fakes({ subscribed: ENDPOINT, devices: [{ id: "other", endpointHash: "0" }, { id: "mine", endpointHash: hash }] });
  await forgetThisDevice(db, env, "user-1");
  assert.equal(current(), null);
  assert.deepEqual(calls.filter(call => call[0] !== "unsubscribe"),
    [["get_alert_settings", { p_user: "user-1" }], ["remove_alert_device", { p_user: "user-1", p_id: "mine", p_endpoint_hash: hash }]]);
});

test("this browser is still unsubscribed when the database cannot be reached", async () => {
  const { env, db, current } = fakes({ subscribed: ENDPOINT, failRpc: "get_alert_settings" });
  await forgetThisDevice(db, env, "user-1");
  assert.equal(current(), null);
});

test("a subscription another account holds is made again, once", async () => {
  const first = fakes({ subscribed: ENDPOINT, conflicts: 1 });
  assert.equal(await registerDevice(first.db, first.env, "user-1", "-_8A"), "added");
  assert.deepEqual(first.calls.map(call => call[0]), ["ask", "add_alert_device", "unsubscribe", "add_alert_device"]);

  const still = fakes({ conflicts: 2 });
  await assert.rejects(registerDevice(still.db, still.env, "user-1", "-_8A"), { message: "alert_device_conflict" });
  assert.equal(still.calls.filter(call => call[0] === "add_alert_device").length, 2);
});

test("a changed subscription is swapped in one step, and a removed phone stays removed", async () => {
  const oldHash = await endpointHash("https://fcm.googleapis.com/fcm/send/old");
  for (const gone of [false, true]) {
    const { env, db, calls, store } = fakes({ subscribed: ENDPOINT, gone });
    store.set("intrn:push:v1", JSON.stringify({ userId: "user-1", endpointHash: oldHash }));
    await syncDevice(db, env, "user-1");
    assert.deepEqual(calls[0], ["replace_alert_device", { p_user: "user-1", p_old_hash: oldHash, p_endpoint: ENDPOINT, p_p256dh: "p", p_auth: "a" }]);
    assert.deepEqual(calls.map(call => call[0]), gone ? ["replace_alert_device", "get_alert_settings"] : ["replace_alert_device"]);
    assert.equal(store.size, gone ? 0 : 1);
  }
});

test("a phone removed elsewhere is not added back, and another account drops the subscription", async () => {
  const hash = await endpointHash(ENDPOINT);
  const same = fakes({ subscribed: ENDPOINT });
  same.store.set("intrn:push:v1", JSON.stringify({ userId: "user-1", endpointHash: hash }));
  await syncDevice(same.db, same.env, "user-1");
  assert.deepEqual(same.calls, []);

  const other = fakes({ subscribed: ENDPOINT });
  other.store.set("intrn:push:v1", JSON.stringify({ userId: "user-1", endpointHash: hash }));
  await syncDevice(other.db, other.env, "user-2");
  assert.equal(other.current(), null);
  assert.equal(other.store.size, 0);
});

test("a stale settings page cannot unsubscribe another account or a different live address", async () => {
  const { removeDevice } = await import("./push.ts");
  const hash = await endpointHash(ENDPOINT);
  const device = { id: "mine", endpointHash: hash, createdAt: "", label: "Phone" };
  const stale = fakes({ subscribed: ENDPOINT, failRpc: "remove_alert_device" });
  stale.store.set("intrn:push:v1", JSON.stringify({ userId: "new-user", endpointHash: hash }));
  await assert.rejects(removeDevice(stale.db, stale.env, "old-user", device));
  assert.equal(stale.current(), ENDPOINT);
  assert.equal(stale.store.size, 1);
  const moved = fakes({ subscribed: ENDPOINT });
  moved.store.set("intrn:push:v1", JSON.stringify({ userId: "new-user", endpointHash: hash }));
  assert.equal(await removeDevice(moved.db, moved.env, "old-user", device), false);
  assert.equal(moved.current(), ENDPOINT);
  assert.equal(moved.store.size, 1);
  const rotated = fakes({ subscribed: ENDPOINT + "-new" });
  assert.equal(await removeDevice(rotated.db, rotated.env, "old-user", device), false);
  assert.equal(rotated.current(), ENDPOINT + "-new");
  const own = fakes({ subscribed: ENDPOINT });
  own.store.set("intrn:push:v1", JSON.stringify({ userId: "old-user", endpointHash: hash }));
  assert.equal(await removeDevice(own.db, own.env, "old-user", device), true);
  assert.deepEqual(own.calls.map(call => call[0]), ["remove_alert_device", "unsubscribe"]);
});

test("sign-out removes the marked device even without a live subscription", async () => {
  const hash = await endpointHash(ENDPOINT);
  const { env, db, calls, store } = fakes({ devices: [{ id: "mine", endpointHash: hash }, { id: "other", endpointHash: "0" }] });
  store.set("intrn:push:v1", JSON.stringify({ userId: "user-1", endpointHash: hash }));
  await forgetThisDevice(db, env, "user-1");
  assert.deepEqual(calls, [["get_alert_settings", { p_user: "user-1" }],
    ["remove_alert_device", { p_user: "user-1", p_id: "mine", p_endpoint_hash: hash }]]);
  assert.equal(store.size, 0);
});

test("the phone is told it was signed out until one side has removed it", async () => {
  const devices = [{ id: "mine", endpointHash: await endpointHash(ENDPOINT) }];
  const both = fakes({ subscribed: ENDPOINT, devices, stuck: true, failRpc: "remove_alert_device" });
  await forgetThisDevice(both.db, both.env, "user-1");
  assert.equal(both.flag.signedOut, true);

  for (const options of [{}, { stuck: true }, { failRpc: "remove_alert_device" }]) {
    const one = fakes({ subscribed: ENDPOINT, devices, ...options });
    await forgetThisDevice(one.db, one.env, "user-1");
    assert.equal(one.flag.signedOut, false, JSON.stringify(options));
  }
  // The next person who adds this phone gets their own alerts normally.
  both.flag.signedOut = true;
  const next = fakes({ subscribed: ENDPOINT });
  next.flag.signedOut = true;
  await registerDevice(next.db, next.env, "user-2", "-_8A");
  assert.equal(next.flag.signedOut, false);
});

test("another account's leftover subscription stays marked until it is really gone", async () => {
  const { env, db, store, flag } = fakes({ subscribed: ENDPOINT, stuck: true });
  store.set("intrn:push:v1", JSON.stringify({ userId: "user-1", endpointHash: await endpointHash(ENDPOINT) }));
  await assert.rejects(syncDevice(db, env, "user-2"));
  assert.equal(flag.signedOut, true);
  assert.equal(store.size, 1, "so the next page tries again");
});
