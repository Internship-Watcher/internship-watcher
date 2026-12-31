import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = () => readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

function worker() {
  const listeners: Record<string, (event: unknown) => void> = {};
  const shown: [string, { body: string; tag: string; data: { url: string } }][] = [];
  const opened: string[] = [];
  const posted: { url: string; body: unknown }[] = [];
  const self = {
    location: { origin: "https://intrn.test" },
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; },
    registration: {
      showNotification: async (title: string, options: never) => { shown.push([title, options]); },
      pushManager: { subscribe: async () => ({ toJSON: () => ({ endpoint: "https://new", keys: { p256dh: "p", auth: "a" } }) }) },
    },
    clients: { matchAll: async () => [], openWindow: async (url: string) => { opened.push(url); } },
  };
  const fetch = async (url: string, init: { body: string }) => { posted.push({ url, body: JSON.parse(init.body) }); return { ok: true }; };
  runInNewContext(source(), { self, fetch, URL });
  const fire = async (type: string, event: object) => {
    let waited: Promise<unknown> | undefined;
    listeners[type]({ ...event, waitUntil: (promise: Promise<unknown>) => { waited = promise; } });
    await waited;
  };
  return { listeners, shown, opened, posted, fire };
}

test("the worker never handles page requests or caches anything", () => {
  assert.equal(worker().listeners.fetch, undefined);
  assert.doesNotMatch(source(), /caches|importScripts/);
});

test("a push shows one alert, even when its data is unreadable", async () => {
  const { fire, shown } = worker();
  await fire("push", { data: { json: () => ({ title: "2 new roles", body: "Acme", url: "/settings#alerts", tag: "jobs" }) } });
  await fire("push", { data: { json: () => { throw new Error("bad"); } } });
  assert.deepEqual([shown[0][0], shown[0][1].body, shown[0][1].tag, shown[0][1].data.url], ["2 new roles", "Acme", "jobs", "/settings#alerts"]);
  assert.equal(shown[1][1].data.url, "/");
});

test("tapping an alert opens pages on this site only", async () => {
  const { fire, opened } = worker();
  for (const url of ["/?q=acme#x", "https://evil.test/a", "//evil.test/a", "/\\evil.test", "javascript:alert(1)", undefined]) {
    await fire("notificationclick", { notification: { data: { url }, close() {} } });
  }
  assert.deepEqual(opened, ["https://intrn.test/?q=acme#x", ...Array(5).fill("https://intrn.test/")]);
});

test("a changed subscription is resubscribed and reported to the site", async () => {
  const { fire, posted } = worker();
  await fire("pushsubscriptionchange", { oldSubscription: { endpoint: "https://old", options: { userVisibleOnly: true } } });
  assert.deepEqual(posted, [{ url: "/api/alerts/device", body: { oldEndpoint: "https://old", endpoint: "https://new", p256dh: "p", auth: "a" } }]);
});
