import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { sanitize, renderPage, loadStatus, _resetMemoryCache } from "./worker.js";

const sample = JSON.parse(readFileSync(new URL("./sample-status.json", import.meta.url), "utf8"));
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; _resetMemoryCache(); });

const env = { STATUS_URL: "https://pinger.example.workers.dev/status.json" };

test("sanitize keeps whitelisted fields and drops secrets and unknown keys", () => {
  const dirty = structuredClone(sample);
  dirty.components[0].token = "SECRET";
  dirty.components[0].run_url = "https://github.com/private/run/1";
  dirty.secret = "x";
  const out = sanitize(dirty);
  assert.equal(JSON.stringify(out).includes("SECRET"), false);
  assert.equal(JSON.stringify(out).includes("private/run"), false);
  assert.equal(out.secret, undefined);
  assert.equal(out.components.length, 5);
});

test("sanitize rejects malformed input and normalises bad states and day arrays", () => {
  assert.throws(() => sanitize(null));
  assert.throws(() => sanitize({ version: 2 }));
  const odd = structuredClone(sample);
  odd.components[0].state = "<script>";
  odd.days.pipeline = ["operational", "bogus"];
  const out = sanitize(odd);
  assert.equal(out.components[0].state, "unknown");
  assert.deepEqual(out.days.pipeline, ["operational", "unknown"]);
});

test("renderPage escapes text, shows state, 30-day bars and incidents", () => {
  const dirty = structuredClone(sample);
  dirty.components[0].name = "<img src=x onerror=alert(1)>";
  const html = renderPage(sanitize(dirty), { now: Date.parse("2026-12-14T18:00:00Z") });
  assert.equal(html.includes("<img src=x"), false);
  assert.match(html, /&lt;img/);
  assert.match(html, /Workday laptop/);
  assert.match(html, /118\s*\/\s*121/);
  assert.match(html, /Workday laptop heartbeat missing/);
  assert.equal((html.match(/class="day /g) || []).length, 150);
});

test("renderPage banner reflects worst component state", () => {
  const html = renderPage(sanitize(sample), { now: Date.parse("2026-12-14T18:00:00Z") });
  assert.match(html, /Major outage|Partial outage/);
  const ok = structuredClone(sample);
  for (const c of ok.components) c.state = "operational";
  ok.incidents.open = [];
  assert.match(renderPage(sanitize(ok), { now: Date.parse("2026-12-14T18:00:00Z") }), /All systems operational/);
});

test("loadStatus fetches the pinger once and serves cache within TTL", async () => {
  let calls = 0;
  globalThis.fetch = async (url) => { calls += 1; assert.equal(url, env.STATUS_URL); return Response.json(sample); };
  const a = await loadStatus(env, { now: 1000 });
  const b = await loadStatus(env, { now: 1000 + 30_000 });
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  await loadStatus(env, { now: 1000 + 120_000 });
  assert.equal(calls, 2);
});

test("loadStatus serves stale data marked stale when the pinger fails", async () => {
  globalThis.fetch = async () => Response.json(sample);
  await loadStatus(env, { now: 0 });
  globalThis.fetch = async () => new Response("nope", { status: 500 });
  const out = await loadStatus(env, { now: 10 * 60_000 });
  assert.equal(out.stale, true);
  assert.equal(out.data.components.length, 5);
});

test("loadStatus with no cache and a failing pinger returns null data", async () => {
  globalThis.fetch = async () => { throw new Error("down"); };
  const out = await loadStatus(env, { now: 0 });
  assert.equal(out.data, null);
});

test("fetch handler serves html, json, rejects other methods and paths, never forwards secrets", async () => {
  let headers;
  globalThis.fetch = async (_u, o) => { headers = o?.headers; return Response.json(sample); };
  const e = { ...env, STATUS_TOKEN: "t" };
  const page = await worker.fetch(new Request("https://s.example/"), e);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("cache-control"), /max-age=/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  const json = await worker.fetch(new Request("https://s.example/api/status"), e);
  assert.equal((await json.json()).components.length, 5);
  assert.equal((await worker.fetch(new Request("https://s.example/x"), e)).status, 404);
  assert.equal((await worker.fetch(new Request("https://s.example/", { method: "POST" }), e)).status, 405);
  assert.equal(headers?.Authorization, undefined);
});

test("fetch handler shows an unavailable page (503) with no data and no STATUS_URL", async () => {
  const res = await worker.fetch(new Request("https://s.example/"), {});
  assert.equal(res.status, 503);
});
