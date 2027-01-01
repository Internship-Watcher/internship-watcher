// Phone alerts in the browser: subscribe, remember which subscription is ours, and remove it.
import { parseAlertSettings, type AlertDevice } from "./alerts.ts";

const MARKER = "intrn:push:v1";
// The service worker reads this one, so it can't be in localStorage.
const SIGNED_OUT = "/push-signed-out";
const FORGET_TIMEOUT_MS = 4000;

type Subscription = {
  endpoint: string;
  options?: { applicationServerKey: ArrayBuffer | null };
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
};
type Registration = {
  pushManager: {
    getSubscription(): Promise<Subscription | null>;
    subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<Subscription>;
  };
};
export type PushEnv = {
  /** `create` installs the service worker; without it, only an existing one is returned. */
  registration(create: boolean): Promise<Registration | null>;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** While set, the service worker shows no job details and removes the subscription when a push arrives. */
  signedOut: { set(value: boolean): Promise<void> };
  userAgent: string;
};
export type AlertDb = { rpc(name: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };
export type Platform = "ios" | "android" | "other";

export function phonePlatform(userAgent: string, maxTouchPoints = 0): Platform {
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  if (/android/i.test(userAgent)) return "android";
  // iPadOS asks for desktop sites by calling itself a Mac.
  return /macintosh/i.test(userAgent) && maxTouchPoints > 1 ? "ios" : "other";
}

export function deviceLabel(userAgent: string) {
  if (/ipad/i.test(userAgent)) return "iPad";
  if (/iphone|ipod/i.test(userAgent)) return "iPhone";
  const browser = /edg/i.test(userAgent) ? "Edge" : /samsungbrowser/i.test(userAgent) ? "Samsung Internet"
    : /firefox/i.test(userAgent) ? "Firefox" : /chrome/i.test(userAgent) ? "Chrome" : "Browser";
  return `${/android/i.test(userAgent) ? "Android" : "Computer"} (${browser})`;
}

export async function endpointHash(endpoint: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function applicationServerKey(base64Url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function pushSupported() {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

export function browserPush(): PushEnv {
  return {
    async registration(create) {
      if (!pushSupported()) return null;
      if (!create) return await navigator.serviceWorker.getRegistration("/") ?? null;
      await navigator.serviceWorker.register("/sw.js");
      return navigator.serviceWorker.ready;
    },
    permission: () => (typeof Notification === "undefined" ? "denied" : Notification.permission),
    requestPermission: () => Notification.requestPermission(),
    storage: {
      // Private windows can refuse storage; alerts still work without the marker.
      getItem: key => { try { return localStorage.getItem(key); } catch { return null; } },
      setItem: (key, value) => { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
      removeItem: key => { try { localStorage.removeItem(key); } catch { /* ignore */ } },
    },
    signedOut: {
      async set(value) {
        try {
          const cache = await caches.open("intrn-push");
          await (value ? cache.put(SIGNED_OUT, new Response("")) : cache.delete(SIGNED_OUT));
        } catch { /* Private windows can refuse storage. */ }
      },
    },
    userAgent: navigator.userAgent,
  };
}

async function call(db: AlertDb, name: string, args?: Record<string, unknown>) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

async function savedDevices(db: AlertDb, userId: string): Promise<AlertDevice[]> {
  return parseAlertSettings(await call(db, "get_alert_settings", { p_user: userId }))?.devices ?? [];
}

function marker(env: PushEnv): { userId: string; endpointHash: string } | null {
  try {
    const value = JSON.parse(env.storage.getItem(MARKER) ?? "null");
    return typeof value?.userId === "string" && typeof value.endpointHash === "string" ? value : null;
  } catch {
    return null;
  }
}

const remember = (env: PushEnv, userId: string, hash: string) => env.storage.setItem(MARKER, JSON.stringify({ userId, endpointHash: hash }));

function address(subscription: Subscription) {
  const { keys } = subscription.toJSON();
  if (!keys?.p256dh || !keys.auth) throw new Error("subscription has no keys");
  return { p_endpoint: subscription.endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth };
}

export async function currentEndpointHash(env: PushEnv) {
  const subscription = await (await env.registration(false))?.pushManager.getSubscription();
  return subscription ? endpointHash(subscription.endpoint) : null;
}

/** Call from a tap: the permission prompt is the first thing that happens. */
export async function registerDevice(db: AlertDb, env: PushEnv, userId: string, publicKey: string): Promise<"added" | "denied"> {
  if (await env.requestPermission() !== "granted") return "denied";
  const registration = await env.registration(true);
  if (!registration) throw new Error("push is not supported");
  const key = applicationServerKey(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  const oldKey = subscription?.options?.applicationServerKey;
  // A subscription made with an earlier key can't be reused.
  if (subscription && oldKey && new Uint8Array(oldKey).join() !== key.join()) {
    await subscription.unsubscribe();
    subscription = null;
  }
  const subscribe = () => registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const add = (value: Subscription) => call(db, "add_alert_device", { p_user: userId, ...address(value), p_label: deviceLabel(env.userAgent) });
  subscription ??= await subscribe();
  try {
    await add(subscription);
  } catch (error) {
    if (!(error as { message?: string }).message?.includes("alert_device_conflict")) throw error;
    // Another account holds this address under other keys: get a new one, once.
    await subscription.unsubscribe();
    subscription = await subscribe();
    await add(subscription);
  }
  await env.signedOut.set(false);
  remember(env, userId, await endpointHash(subscription.endpoint));
  return "added";
}

/** Confirm ownership at removal, then clean up only the browser address that was removed. */
export async function removeDevice(db: AlertDb, env: PushEnv, userId: string, device: AlertDevice) {
  const removed = await call(db, "remove_alert_device", {
    p_user: userId, p_id: device.id, p_endpoint_hash: device.endpointHash,
  });
  if (removed !== true) throw new Error("alert_device_changed");
  const subscription = await (await env.registration(false))?.pushManager.getSubscription();
  if (!subscription || await endpointHash(subscription.endpoint) !== device.endpointHash) return false;
  const saved = marker(env);
  if (saved && (saved.userId !== userId || saved.endpointHash !== device.endpointHash)) return false;
  if (!await subscription.unsubscribe().catch(() => false)) return false;
  // Another tab may have taken ownership while the browser was unsubscribing.
  const current = marker(env);
  if (current?.userId === userId && current.endpointHash === device.endpointHash) env.storage.removeItem(MARKER);
  return true;
}

/** Stops alerts on this browser. Never throws, so signing out can't be blocked by it. */
export async function forgetThisDevice(db: AlertDb, env: PushEnv, userId: string) {
  const forget = async () => {
    const saved = marker(env);
    if (saved && saved.userId !== userId) return;
    env.storage.removeItem(MARKER);

    // Either side is enough: the push service refuses a removed address, and the sender skips a removed device.
    let gone = false;
    const unsubscribe = async () => {
      const subscription = await (await env.registration(false))?.pushManager.getSubscription();
      if (!subscription || marker(env)) return null;
      await env.signedOut.set(true);
      const hash = await endpointHash(subscription.endpoint);
      gone = await subscription.unsubscribe().catch(() => false);
      if (gone) await env.signedOut.set(false);
      return hash;
    };
    let devices: Promise<AlertDevice[]> | undefined;
    const remove = async (hash: string | null) => {
      if (!hash) return;
      const device = (await (devices ??= savedDevices(db, userId))).find(item => item.endpointHash === hash);
      if (device) await call(db, "remove_alert_device", { p_user: userId, p_id: device.id, p_endpoint_hash: hash });
    };

    // At the same time, so a browser that hangs can't use up the time the server needs.
    const savedRemoval = saved && remove(saved.endpointHash);
    savedRemoval?.catch(() => {});
    const hash = await unsubscribe();
    await (saved && (!hash || hash === saved.endpointHash) ? savedRemoval : remove(hash));
    if (hash && !gone && !marker(env)) await env.signedOut.set(false);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    forget().catch(() => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, FORGET_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
}

/** Catches a subscription the browser changed, and one left behind by another account. */
export async function syncDevice(db: AlertDb, env: PushEnv, userId: string) {
  const saved = marker(env);
  if (!saved) return;
  const subscription = await (await env.registration(false))?.pushManager.getSubscription();
  if (saved.userId !== userId) {
    if (subscription) {
      await env.signedOut.set(true);
      if (!await subscription.unsubscribe()) throw new Error("another account's alerts are still on this device");
      await env.signedOut.set(false);
    }
    env.storage.removeItem(MARKER);
    return;
  }
  if (!subscription || env.permission() !== "granted") return;
  const hash = await endpointHash(subscription.endpoint);
  if (hash === saved.endpointHash) return;
  const swapped = await call(db, "replace_alert_device", { p_user: userId, p_old_hash: saved.endpointHash, ...address(subscription) });
  // False means the old one is gone: already swapped by the worker, or removed in Settings, which stays removed.
  if (swapped === true || (await savedDevices(db, userId)).some(device => device.endpointHash === hash)) return remember(env, userId, hash);
  env.storage.removeItem(MARKER);
}
