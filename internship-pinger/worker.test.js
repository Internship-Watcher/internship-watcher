import test from "node:test";
import assert from "node:assert/strict";
import worker, { IncidentMonitor, parseTargets, runScheduled } from "./worker.js";
import { ALERT_NAMES, displayName, formatNotification } from "./alert-text.js";

const MIN = 60_000;
const BASE = Date.parse("2026-12-14T12:00:00Z");
const TARGET = "a/b:watch.yml";
const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });

function run(id, overrides = {}) {
  // GitHub's public runs API supplies updated_at, not completed_at.
  return { id, run_attempt: 1, status: "completed", conclusion: "success", event: "schedule",
    created_at: new Date(BASE).toISOString(), updated_at: new Date(BASE).toISOString(),
    run_started_at: new Date(BASE).toISOString(), html_url: `https://github.com/a/b/actions/runs/${id}`,
    ...overrides };
}
function harness(extra = {}) {
  const data = new Map();
  const storage = { async get(k) { return structuredClone(data.get(k)); },
    async put(k, v) { data.set(k, structuredClone(v)); } };
  const env = { TARGETS: TARGET, TARGET_CONFIG: JSON.stringify({ [TARGET]: { dispatch: true } }),
    DISCORD_WEBHOOK_URL: "https://discord.test/hook", ...extra };
  let object;
  const restart = () => { object = new IncidentMonitor({ storage }, env); };
  restart();
  env.INCIDENTS = { idFromName: (n) => n, get: () => ({ fetch: (...args) => object.fetch(new Request(...args)) }) };
  const h = { env, data, restart, now: BASE, messages: [], requests: [], runs: [run(1)],
    workflowState: "active", discordStatus: 204, apiStatus: 200, dispatchStatus: 204,
    pages: null, schedule: null, success: null };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    h.requests.push(url.href);
    if (url.hostname === "discord.test") {
      h.messages.push(JSON.parse(options.body).content);
      if (h.discordStatus === "timeout") throw new Error("secret URL must not leak");
      return new Response(null, { status: h.discordStatus });
    }
    if (url.pathname.endsWith("/dispatches")) return new Response(null, { status: h.dispatchStatus });
    if (h.apiStatus !== 200) return new Response(null, { status: h.apiStatus });
    if (/\/actions\/runs\/\d+\/attempts\/\d+$/.test(url.pathname)) {
      if (h.directStatus) return new Response(null, { status: h.directStatus });
      return Response.json(h.directRun ?? {});
    }
    if (!url.pathname.endsWith("/runs")) return Response.json({ state: h.workflowState });
    if (h.badPayload) return Response.json(h.badPayload);
    let runs = h.runs;
    const status = url.searchParams.get("status");
    if (url.searchParams.get("event") === "schedule") runs = h.schedule ?? runs.filter((r) => r.event === "schedule");
    else if (status === "success") runs = h.success ?? runs.filter((r) => r.conclusion === "success");
    else if (status) runs = runs.filter((r) => r.status === status);
    else if (h.pages) runs = h.pages[Number(url.searchParams.get("page") || 1) - 1] || [];
    return Response.json({ total_count: runs.length, workflow_runs: runs });
  };
  h.tick = async (minutes = 0) => {
    h.now = BASE + minutes * MIN;
    return runScheduled({ scheduledTime: h.now }, env);
  };
  h.fresh = (minutes, overrides = {}) => { h.runs = [run(100 + minutes, {
    created_at: new Date(BASE + minutes * MIN).toISOString(),
    updated_at: new Date(BASE + minutes * MIN).toISOString(), ...overrides })]; };
  return h;
}

test("failed then successful between polls is confirmed next tick, not hidden", async () => {
  const h = harness();
  h.runs = [run(3), run(2, { conclusion: "failure", updated_at: new Date(BASE - MIN).toISOString() })];
  await h.tick();
  assert.equal(h.messages.length, 0);
  await h.tick(10);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /run failed.*runs\/2/);
  await h.tick(20);
  await h.tick(30);
  assert.equal(h.messages.filter((m) => m.includes("Resolved")).length, 1);
});

test("transient API failure clears without alert; persistent failure confirms off the hour", async () => {
  const h = harness();
  h.apiStatus = 502;
  await h.tick();
  h.apiStatus = 200;
  await h.tick(10);
  assert.equal(h.messages.length, 0);
  h.apiStatus = 403;
  await h.tick(20);
  await h.tick(30);
  assert.ok(h.messages.some((m) => /HTTP 403/.test(m)));
  assert.equal((await h.tick(40)).monitorOk, false);
});

test("durable dedupe, hourly reminders, confirmed recovery, one all clear", async () => {
  const h = harness();
  h.dispatchStatus = 500;
  await h.tick(); await h.tick(10);
  const count = h.messages.length;
  assert.equal(count, 1);
  h.restart();
  await h.tick(10);
  h.fresh(60); await h.tick(60);
  assert.equal(h.messages.length, count);
  h.fresh(70); await h.tick(70);
  assert.equal(h.messages.length, count + 1);
  assert.match(h.messages.at(-1), /^⏰ Still failing: /);
  h.dispatchStatus = 204;
  h.fresh(80); await h.tick(80);
  assert.equal(h.messages.length, count + 1);
  h.fresh(90); await h.tick(90);
  assert.match(h.messages.at(-1), /Resolved/);
  h.fresh(100); await h.tick(100);
  assert.equal(h.messages.length, count + 2);
});

test("duplicate and concurrent ticks dispatch and confirm only once", async () => {
  const h = harness(); h.dispatchStatus = 500;
  await Promise.all([h.tick(), h.tick(), h.tick()]);
  assert.equal(h.messages.length, 0);
  assert.equal(h.requests.filter((u) => u.includes("/dispatches")).length, 1);
  await Promise.all([h.tick(10), h.tick(10)]);
  assert.equal(h.messages.length, 1);
});

test("failed Discord deliveries remain pending through recovery and restart", async () => {
  const h = harness(); h.dispatchStatus = 500; h.discordStatus = 503;
  await h.tick();
  assert.equal((await h.tick(10)).deliveryOk, false);
  h.restart(); h.dispatchStatus = 204;
  await h.tick(20);
  h.discordStatus = 204; h.fresh(30); await h.tick(30);
  assert.ok(h.messages.filter((m) => m.includes("couldn't start the run")).length >= 3);
  assert.match(h.messages.at(-1), /Resolved/);
  const count = h.messages.length;
  h.fresh(40); await h.tick(40);
  assert.equal(h.messages.length, count);
});

for (const [status, text] of [["queued", "waiting to start for"], ["in_progress", "running for"], ["waiting", "waiting for approval for"]]) {
  test(`${status} deadline is independent of a newer successful completion`, async () => {
    const h = harness();
    h.runs.push(run(2, { status, conclusion: null, created_at: new Date(BASE - 30 * MIN).toISOString(),
      run_started_at: new Date(BASE - 30 * MIN).toISOString() }));
    assert.ok((await h.tick()).problems.some((p) => p.includes(text)));
    await h.tick(10);
    assert.ok(h.messages.some((m) => m.includes(text)));
  });
}

for (const [workflow, limit] of [["pipeline.yml", 25], ["watch.yml", 30], ["postings.yml", 840]]) {
  test(`${workflow} freshness threshold includes exactly ${limit} minutes`, async () => {
    const target = `Internship-Watcher/internship-watcher:${workflow}`;
    const h = harness({ TARGETS: target, TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
    h.runs = [run(1, { created_at: new Date(BASE - limit * MIN + 1).toISOString(),
      updated_at: new Date(BASE - limit * MIN + 1).toISOString() })];
    assert.ok(!(await h.tick()).problems.some((p) => p.includes("no successful run in")));
    h.runs[0].updated_at = new Date(BASE - limit * MIN).toISOString();
    const result = await h.tick(0.001);
    assert.ok(result.problems.some((p) => p.includes(`no successful run in ${limit >= 60 ? `${limit / 60} h` : `${limit} min`}`)));
  });
}

test("disabled workflow and missing schedule are not masked by dispatch success", async () => {
  const h = harness(); h.workflowState = "disabled_inactivity";
  h.runs = [run(1, { event: "workflow_dispatch" })];
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("disabled_inactivity")));
  assert.ok(h.messages.some((m) => m.includes("hasn't run on schedule")));
});

test("event-driven workflows are monitor-only and never invent missing schedules", async () => {
  const h = harness({ TARGETS: "a/b:website.yml,a/b:test.yml", TARGET_CONFIG: "{}" });
  h.runs = [];
  assert.deepEqual((await h.tick()).problems, []);
  assert.ok(!h.requests.some((u) => u.includes("dispatches")));
  h.runs = [run(5, { conclusion: "cancelled", event: "push" })];
  await h.tick(10); await h.tick(20);
  assert.ok(h.messages.some((m) => m.includes("cancelled")));
});

test("unknown timestamps and malformed payloads are not healthy", async () => {
  const h = harness(); h.runs = [run(1, { updated_at: "nonsense" })];
  assert.ok((await h.tick()).problems.some((p) => p.includes("no valid time")));
  await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("no valid time")));
  h.badPayload = { workflow_runs: [null] };
  assert.equal((await h.tick(20)).monitorOk, false);
});

test("a failure on page two is detected; history truncation is not false green", async () => {
  const h = harness();
  h.pages = [Array.from({ length: 100 }, (_, i) => run(1000 + i)), [run(2, { conclusion: "failure" })]];
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("runs/2")));
  h.pages = Array.from({ length: 5 }, (_, page) => Array.from({ length: 100 }, (_, i) => run(2000 + page * 100 + i)));
  assert.equal((await h.tick(20)).monitorOk, false);
});

test("an old waiting run beyond the recent history cutoff still alerts", async () => {
  const h = harness();
  const waiting = run(42, { status: "waiting", conclusion: null, created_at: at(-26 * 60) });
  h.runs = [run(1, { created_at: at(-25 * 60) }), waiting];
  h.pages = [
    Array.from({ length: 100 }, (_, i) => run(1000 + i, { created_at: at(-25 * 60) })),
    [waiting],
  ];
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("waiting for approval") && m.includes("runs/42")));
});

test("a later success resolves a legacy failure with no finish time", async () => {
  const h = harness();
  h.runs = [run(42, { conclusion: "failure", updated_at: null })];
  await h.tick(); await h.tick(10);
  assert.equal(h.data.get("state").incidents[`${TARGET}/failed/42:1`].historicalAt, null);
  h.restart();
  for (const minute of [20, 30, 80]) { h.fresh(minute); await h.tick(minute); }
  assert.equal(h.data.get("state").incidents[`${TARGET}/failed/42:1`].closedAt, BASE + 30 * MIN);
  assert.ok(h.messages.some((m) => m.includes("Resolved") && m.includes("runs/42")));
  assert.ok(!h.messages.some((m) => m.includes("Still failing") && m.includes("runs/42")));
});

test("one attempt recheck saves the corrected finish and a real failure keeps reminding", async () => {
  const h = harness();
  h.runs = [run(42, { conclusion: "failure", updated_at: null })];
  await h.tick(); await h.tick(10);
  h.runs = [run(43, { conclusion: "skipped", updated_at: at(20), created_at: at(20) })];
  h.directRun = run(42, { conclusion: "failure", updated_at: at(5) });
  await h.tick(20);
  assert.equal(h.data.get("state").incidents[`${TARGET}/failed/42:1`].historicalAt, BASE + 5 * MIN);
  h.directStatus = 503;
  h.restart(); await h.tick(80);
  assert.equal(h.requests.filter((u) => u.endsWith("/runs/42/attempts/1")).length, 1);
  assert.ok(h.messages.some((m) => m.includes("Still failing") && m.includes("runs/42")));
  for (const minute of [90, 100]) { h.fresh(minute); await h.tick(minute); }
  assert.ok(h.messages.some((m) => m.includes("Resolved") && m.includes("runs/42")));
});

test("API lookup failure cannot falsely recover an already open run incident", async () => {
  const h = harness(); h.runs = [run(2, { conclusion: "failure" })];
  await h.tick(); await h.tick(10);
  h.apiStatus = 502;
  await h.tick(20); await h.tick(30);
  assert.ok(!h.messages.some((m) => m.includes("Resolved")));
});

test("missing durable binding fails closed, without stateless alert delivery", async () => {
  const h = harness(); delete h.env.INCIDENTS;
  await assert.rejects(h.tick(), /INCIDENTS/);
  assert.equal(h.requests.length, 0);
});

test("target metadata validates overrides and preserves legacy target selection", () => {
  assert.equal(parseTargets({ REPO: "a/b" }).targets[0].dispatch, true);
  assert.equal(parseTargets({ TARGETS: "a/b:custom.yml" }).targets[0].dispatch, false);
  assert.equal(parseTargets({ TARGETS: "a/b:postings.yml" }).targets[0].staleMs, 840 * MIN);
  assert.ok(parseTargets({ TARGETS: TARGET, TARGET_CONFIG: '{"a/b:watch.yml":{"queueMinutes":-1}}' }).invalid.length);
});

async function health(h, sources, at = h.now) {
  return worker.fetch(new Request("https://monitor.test/health", { method: "POST",
    headers: { Authorization: "Bearer test-health-token", "Content-Type": "application/json" },
    body: JSON.stringify({ last_completed_scan: at / 1000, sources }) }), h.env);
}

test("authenticated health intake rejects public reads, malformed and older snapshots", async () => {
  const h = harness({ PIPELINE_HEALTH_TOKEN: "test-health-token" });
  assert.equal((await worker.fetch(new Request("https://monitor.test/health"), h.env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://monitor.test/health", { method: "POST", body: "{}" }), h.env)).status, 401);
  assert.equal((await health(h, { board: { ok: true } }, Date.now())).status, 204);
  assert.equal((await health(h, { board: { ok: false } }, BASE)).status, 409);
});

test("one down source and stale/missing laptop feed alert independently of green runs", async () => {
  const h = harness({ PIPELINE_HEALTH_TOKEN: "test-health-token", SOURCE_HEALTH_ENABLED: "true" });
  // Keep intake clock realistic; scheduler fake clock starts from the same epoch.
  await health(h, { board: { ok: false, failing_since: (BASE - 5 * 60 * MIN) / 1000 },
    "workday:laptop-results": { ok: false, skipped: true, laptop_unavailable_since: (BASE - 30 * MIN) / 1000 } });
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.startsWith("🔴 Problem: **Job sources**: board has been down since <t:")));
  assert.ok(h.messages.some((m) => m.includes("laptop")));
});

test("laptop outage only hides real Workday hosts, not lookalike sources", async () => {
  const h = harness({ PIPELINE_HEALTH_TOKEN: "test-health-token", SOURCE_HEALTH_ENABLED: "true" });
  const since = (BASE - 5 * 60 * MIN) / 1000;
  await health(h, { "https://evil.example/?myworkdayjobs.com": { ok: false, failing_since: since },
    "https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/careers/jobs": { ok: false, failing_since: since },
    "workday:laptop-results": { ok: false, laptop_unavailable_since: (BASE - 30 * MIN) / 1000 } });
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("https://evil.example/?myworkdayjobs.com has been down")));
  assert.ok(!h.messages.some((m) => m.includes("acme")));
});

test("missing or stale pipeline health is explicit; unavailable health never clears source outage", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("hasn't reported source health")));
  await health(h, { board: { ok: false, failing_since: (BASE - 6 * 60 * MIN) / 1000 } }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  h.fresh(60); await h.tick(60); h.fresh(70); await h.tick(70);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && m.includes("board")));
});

test("timed-out webhook retries the same durable event ID without exposing exception text", async () => {
  const h = harness(); h.dispatchStatus = 500; h.discordStatus = "timeout";
  await h.tick(); await h.tick(10);
  const first = h.messages[0];
  const outboxIds = () => h.data.get("state").incidents[`${TARGET}/dispatch`].outbox.map(({ id }) => id);
  const ids = outboxIds();
  assert.equal(ids.length, 1);
  assert.ok(ids[0]);
  h.restart(); await h.tick(20);
  assert.deepEqual(outboxIds(), ids);
  h.discordStatus = 204;
  await h.tick(30);
  assert.deepEqual(outboxIds(), []);
  assert.equal(h.messages[1], first);
  assert.equal(h.messages[2], first);
  assert.ok(!h.messages.join("\n").includes("secret URL"));
});

test("failed all-clear delivery retries once successfully, and later incidents alert again", async () => {
  const h = harness(); h.dispatchStatus = 500;
  await h.tick(); await h.tick(10);
  h.dispatchStatus = 204;
  await h.tick(20);
  h.discordStatus = 503; h.fresh(30); await h.tick(30);
  assert.match(h.messages.at(-1), /Resolved/);
  const recovery = h.messages.at(-1);
  h.restart(); h.discordStatus = 204; h.fresh(40); await h.tick(40);
  assert.equal(h.messages.at(-1), recovery);
  const count = h.messages.length;
  h.dispatchStatus = 500; h.fresh(50); await h.tick(50); h.fresh(60); await h.tick(60);
  assert.equal(h.messages.length, count + 1);
  assert.match(h.messages.at(-1), /^🔴 Problem: /);
});

test("a failure aging out of history remains open until a later successful run", async () => {
  const h = harness({ TARGETS: "a/b:test.yml", TARGET_CONFIG: "{}" });
  h.runs = [run(2, { conclusion: "failure" })];
  await h.tick(); await h.tick(10);
  h.runs = [];
  await h.tick(24 * 60 + 10); await h.tick(24 * 60 + 20);
  assert.ok(!h.messages.some((m) => m.includes("Resolved")));
  h.fresh(24 * 60 + 30); await h.tick(24 * 60 + 30);
  h.fresh(24 * 60 + 40); await h.tick(24 * 60 + 40);
  assert.equal(h.messages.filter((m) => m.includes("Resolved")).length, 1);
});

test("a transient unhealthy tick before confirmation does not create a recovery message", async () => {
  const h = harness(); h.dispatchStatus = 500;
  await h.tick(); h.dispatchStatus = 204;
  await h.tick(10); await h.tick(20);
  assert.deepEqual(h.messages, []);
});

test("skipped individual source outages are monitored but normal throttle is not", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  await health(h, { blocked: { ok: false, skipped: true, unavailable_since: (BASE - 5 * 60 * MIN) / 1000 },
    throttle: { ok: false, skipped: true },
    grace: { ok: false, failing_since: (BASE - 5 * 60 * MIN + 1) / 1000 } });
  const first = await h.tick();
  assert.ok(first.problems.some((m) => m.includes("blocked")));
  assert.ok(!first.problems.some((m) => m.includes("throttle") || m.includes("grace")));
  await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("blocked")));
  assert.ok(!h.messages.some((m) => m.includes("throttle")));
});

test("health intake rejects invalid source records and future snapshots", async () => {
  const h = harness({ PIPELINE_HEALTH_TOKEN: "test-health-token" });
  assert.equal((await health(h, { board: null })).status, 400);
  assert.equal((await health(h, {})).status, 400);
  assert.equal((await health(h, { board: { ok: true } }, Date.now() + 10 * MIN)).status, 400);
});

test("out-of-order ticks do not replay dispatches or change persisted time", async () => {
  const h = harness();
  await h.tick(20); await h.tick(10);
  assert.equal(h.requests.filter((u) => u.includes("dispatches")).length, 1);
  assert.equal(h.data.get("state").lastTick, BASE + 20 * MIN);
});

test("a laptop outage cannot falsely recover an already down Workday board", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  const board = "https://example.wd5.myworkdayjobs.com/wday/cxs/example/jobs";
  await health(h, { [board]: { ok: false, unavailable_since: (BASE - 5 * 60 * MIN) / 1000, skipped: true } });
  await h.tick(); await h.tick(10);
  await health(h, { [board]: { ok: false, skipped: true },
    "workday:laptop-results": { ok: false, skipped: true, laptop_unavailable_since: (BASE + 20 * MIN) / 1000 } }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && m.includes(board)));
});

test("source recovery sends one all-clear and source health deadline includes exactly 30 minutes", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  await health(h, { board: { ok: false, failing_since: (BASE - 5 * 60 * MIN) / 1000 } });
  await h.tick(); await h.tick(10);
  await health(h, { board: { ok: true } }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  assert.equal(h.messages.filter((m) => m.includes("Resolved") && m.includes("board")).length, 1);
  h.fresh(49); assert.ok(!(await h.tick(49)).problems.some((p) => p.includes("source health")));
  h.fresh(50); assert.ok((await h.tick(50)).problems.some((p) => p.includes("source health")));
});

test("a run rerun with a new attempt gets its own confirmed failure alert", async () => {
  const h = harness({ TARGETS: "a/b:test.yml", TARGET_CONFIG: "{}" });
  h.runs = [run(2, { conclusion: "failure" })];
  await h.tick(); await h.tick(10);
  h.runs = [run(2, { conclusion: "failure", run_attempt: 2 })];
  await h.tick(20); await h.tick(30);
  assert.equal(h.messages.filter((m) => m.startsWith("🔴 Problem: ")).length, 2);
});

test("missing webhook never drops due notifications", async () => {
  const h = harness({ DISCORD_WEBHOOK_URL: "" }); h.dispatchStatus = 500;
  await h.tick();
  assert.equal((await h.tick(10)).deliveryOk, false);
  assert.equal(Object.values(h.data.get("state").incidents).flatMap((i) => i.outbox).length, 1);
  h.env.DISCORD_WEBHOOK_URL = "https://discord.test/hook";
  await h.tick(20);
  assert.equal(h.messages.length, 1);
});

test("unknown timestamps are monitor check failures, not successful monitoring", async () => {
  const h = harness(); h.runs = [run(1, { created_at: null, updated_at: null })];
  assert.equal((await h.tick()).monitorOk, false);
});

test("default targets stay within the Workers Free subrequest budget", async () => {
  // Workers Free allows 50 subrequests per invocation; keep headroom for Discord and the heartbeat.
  const h = harness({ TARGETS: "", TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
  h.requests = [];
  await h.tick();
  const github = h.requests.filter((u) => new URL(u).hostname === "api.github.com");
  assert.ok(github.length <= 40, `GitHub subrequests per tick: ${github.length}`);
});

// Independent healthchecks.io heartbeat around the incident monitor.
function withHeartbeat(h, respond = () => new Response("OK")) {
  const inner = globalThis.fetch;
  h.order = []; h.pings = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.startsWith("https://healthcheck.test/")) {
      h.order.push(url); h.pings.push({ url, options });
      return respond(url, options);
    }
    h.order.push("other");
    return inner(input, options);
  };
  h.env.HEALTHCHECK_URL = "https://healthcheck.test/ping";
  return h;
}

test("heartbeat starts before checks and succeeds after a healthy tick", async () => {
  const h = withHeartbeat(harness());
  await h.tick();
  assert.equal(h.order[0], "https://healthcheck.test/ping/start");
  assert.equal(h.order.at(-1), "https://healthcheck.test/ping");
  assert.ok(h.order.includes("other"));
});

test("a known target incident is Discord's job, not a heartbeat failure", async () => {
  const h = withHeartbeat(harness());
  h.runs = [run(3), run(2, { conclusion: "failure", updated_at: new Date(BASE - MIN).toISOString() })];
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => /run failed/.test(m)));
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping");
});

test("heartbeat reports failed alert delivery without leaking error details", async () => {
  const h = withHeartbeat(harness());
  h.discordStatus = "timeout";
  h.runs = [run(3), run(2, { conclusion: "failure", updated_at: new Date(BASE - MIN).toISOString() })];
  await h.tick(); await h.tick(10);
  const last = h.pings.at(-1);
  assert.equal(last.url, "https://healthcheck.test/ping/fail");
  assert.match(last.options.body, /alert delivery/i);
  assert.doesNotMatch(last.options.body, /secret/);
});

test("a dispatch failure fails heartbeat and a persistent one still alerts", async () => {
  const h = withHeartbeat(harness());
  h.dispatchStatus = 503;
  assert.equal((await h.tick()).monitorOk, false);
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping/fail");
  await h.tick(10);
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping/fail");
  assert.deepEqual(h.messages, ["🔴 Problem: **b/watch.yml**: couldn't start the run (GitHub API error, HTTP 503)"]);
  assert.ok(h.pings.some((p) => p.url.endsWith("/fail")));
});

test("failed checks (GitHub API down) fail heartbeat", async () => {
  const h = withHeartbeat(harness());
  h.apiStatus = 502;
  assert.equal((await h.tick()).monitorOk, false);
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping/fail");
});

test("an incident monitor error pings /fail as a Worker tick failure", async () => {
  const h = withHeartbeat(harness());
  h.env.INCIDENTS = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response(null, { status: 500 }) }) };
  await assert.rejects(h.tick(), /HTTP 500/);
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping/fail");
  assert.equal(h.pings.at(-1).options.body, "Worker tick failed");
});

test("heartbeat reports a dispatch failure as a monitor failure", async () => {
  const h = withHeartbeat(harness());
  h.dispatchStatus = 503;
  await h.tick();
  assert.equal(h.pings.at(-1).url, "https://healthcheck.test/ping/fail");
  assert.match(h.pings.at(-1).options.body, /monitor/i);
});

test("unset heartbeat makes no heartbeat requests", async () => {
  const h = withHeartbeat(harness());
  delete h.env.HEALTHCHECK_URL;
  await h.tick();
  assert.equal(h.pings.length, 0);
});

test("heartbeat request failures do not throw or prevent checks", async () => {
  const h = withHeartbeat(harness(), () => { throw new Error("unavailable"); });
  const result = await h.tick();
  assert.equal(result.monitorOk, true);
  assert.ok(h.order.includes("other"));
});

test("a stalled heartbeat times out and the tick continues", async () => {
  let signal;
  const h = withHeartbeat(harness(), (url, options) => {
    if (url.endsWith("/start")) { signal = options.signal; return new Promise(() => {}); }
    return new Response("OK");
  });
  const result = await h.tick();
  assert.equal(result.monitorOk, true);
  assert.equal(signal.aborted, true);
});

test("late or absent fallback cron only warns during healthy dispatch; a dispatch outage escalates", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const h = harness();
  h.runs = [run(1, { event: "workflow_dispatch" })];
  assert.deepEqual((await h.tick()).problems, []);
  h.schedule = [run(2, { created_at: new Date(BASE - 600 * MIN).toISOString() })];
  assert.deepEqual((await h.tick(10)).problems, []);
  assert.equal(warn.mock.calls.length, 2);
  assert.equal(h.messages.length, 0);
  h.dispatchStatus = 403;
  await h.tick(11); await h.tick(21);
  assert.ok(h.messages.some(m => m.includes("hasn't run on schedule since <t:")));
  assert.ok(h.messages.some(m => m.includes("couldn't start the run (GitHub API error, HTTP 403)")));
});

test("postings dispatches every twelve hours, including across restarts", async () => {
  const h = harness({ TARGETS: "Internship-Watcher/internship-watcher:postings.yml", TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
  await h.tick(); h.restart(); await h.tick(10); await h.tick(710); await h.tick(720);
  assert.equal(h.requests.filter(u => u.includes("/dispatches")).length, 2);
});

test("public status reports safe persisted run state without invoking GitHub", async (t) => {
  t.mock.method(Date, "now", () => BASE);
  const h = harness({ GH_PAT: "secret-token", SOURCE_HEALTH_ENABLED: "false" });
  await h.tick();
  const count = h.requests.length;
  const response = await worker.fetch(new Request("https://monitor.test/status.json"), h.env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("cache-control"), /max-age/);
  const body = await response.json();
  assert.equal(body.version, 1);
  assert.equal(body.components[0].state, "operational");
  assert.equal(body.components[0].last_run_at, new Date(BASE).toISOString());
  assert.equal(body.components[0].last_success_at, new Date(BASE).toISOString());
  assert.equal(body.last_check_at, new Date(BASE).toISOString());
  assert.doesNotMatch(JSON.stringify(body), /secret-token|discord\.test|actions\/runs|firstSeen|outbox/);
  assert.equal(h.requests.length, count);
});

test("recovery of failed run says recovered and retains compact link", async () => {
  const h = harness();
  h.runs = [run(3), run(2, { conclusion: "failure", updated_at: new Date(BASE - MIN).toISOString() })];
  await h.tick(); await h.tick(10); await h.tick(20); await h.tick(30);
  assert.equal(h.messages.at(-1), "✅ Resolved: **b/watch.yml**: run failed — a later run succeeded — https://github.com/a/b/actions/runs/2");
});

test("only known ghost queues are excluded; other old runs and retries remain monitored", async () => {
  for (const [target, ids] of [["Internship-Watcher/internship-watcher:pipeline.yml", [47900841441, 47900093443]],
    ["avyukthNarra/internship-watcher-discord:watch.yml", [47900093450]]]) {
    const h = harness({ TARGETS: target, TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
    const queued = { status: "queued", conclusion: null, created_at: "2026-12-07T19:20:13Z" };
    h.runs.push(...ids.map(id => run(id, queued)));
    assert.deepEqual((await h.tick()).problems, []);
    h.runs.push(run(ids[0], { ...queued, run_attempt: 2 }), run(999, queued));
    const { problems } = await h.tick(10);
    assert.equal(problems.filter(p => p.includes("waiting to start for")).length, 2);
  }
});

test("alerts are compact: no link preview cards and no internal event line", async () => {
  const h = harness();
  const inner = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (input, options = {}) => {
    if (new URL(input).hostname === "discord.test") bodies.push(JSON.parse(options.body));
    return inner(input, options);
  };
  h.runs = [run(3), run(2, { conclusion: "failure", updated_at: new Date(BASE - MIN).toISOString() })];
  await h.tick(); await h.tick(10);
  assert.ok(bodies.length >= 1);
  for (const body of bodies) {
    assert.equal(body.flags, 4, "SUPPRESS_EMBEDS keeps links clickable without GitHub preview cards");
    assert.doesNotMatch(body.content, /\nEvent:/);
    assert.match(body.content, /https:\/\/github\.com\/.+\/actions\/runs\/2/);
  }
});

test("public status distinguishes missing, stale, failed and unavailable checks", async (t) => {
  let now = BASE;
  t.mock.method(Date, "now", () => now);
  const h = harness({ SOURCE_HEALTH_ENABLED: "false" });
  const status = async () => (await (await worker.fetch(new Request("https://monitor.test/status.json"), h.env)).json()).components[0];
  assert.equal((await status()).state, "unknown");
  h.runs = [run(1, { conclusion: "failure" })];
  await h.tick();
  assert.equal((await status()).state, "outage");
  h.fresh(10); await h.tick(10);
  now = BASE + 41 * MIN;
  assert.equal((await status()).state, "unknown");
  h.apiStatus = 503; await h.tick(50); now = BASE + 50 * MIN;
  assert.equal((await status()).state, "unknown");
});

for (const [status, deadline] of [["queued", 20], ["in_progress", 30]]) {
  test(`status preserves the last result during ${status} until its deadline`, async () => {
    const h = harness({ SOURCE_HEALTH_ENABLED: "false" });
    const pending = run(2, { status, conclusion: null });
    const state = () => h.data.get("state").targetStatus[TARGET].runState;
    h.runs = [pending];
    await h.tick();
    assert.equal(state(), "unknown");
    h.runs = [pending, run(1, { conclusion: "failure" })];
    await h.tick(1);
    assert.equal(state(), "outage");
    h.runs = [pending, run(1)];
    await h.tick(deadline - 1);
    assert.equal(state(), "operational");
    await h.tick(deadline);
    assert.equal(state(), "degraded");
  });
}

// Fresh success (staleMinutes 120) keeps the separate freshness guard out of these results.
function freshStatusHarness(t) {
  const h = harness({ SOURCE_HEALTH_ENABLED: "false",
    TARGET_CONFIG: JSON.stringify({ [TARGET]: { dispatch: true, staleMinutes: 120 } }) });
  t.mock.method(Date, "now", () => h.now);
  h.status = async () => (await (await worker.fetch(new Request("https://monitor.test/status.json"), h.env)).json()).components[0];
  return h;
}
const at = (minutes) => new Date(BASE + minutes * MIN).toISOString();

test("a newer pending run cannot hide an older overdue in-progress run", async (t) => {
  const h = freshStatusHarness(t);
  h.runs = [run(3, { status: "pending", conclusion: null, created_at: at(55), updated_at: at(55) }),
    run(2, { status: "in_progress", conclusion: null, created_at: at(15), run_started_at: at(15), updated_at: at(15) }),
    run(1, { created_at: at(0), updated_at: at(5) })];
  const { problems } = await h.tick(60);
  assert.ok(problems.some((p) => /run has been running for 45 min\b/.test(p)));
  const status = await h.status();
  assert.equal(status.stale, false);
  assert.equal(status.state, "degraded");
  assert.equal(status.detail, "Run exceeded its deadline");
});

test("a newer completed success cannot hide an older overdue in-progress run", async (t) => {
  const h = freshStatusHarness(t);
  h.runs = [run(3, { created_at: at(50), updated_at: at(55) }),
    run(2, { status: "in_progress", conclusion: null, created_at: at(15), run_started_at: at(15), updated_at: at(15) })];
  await h.tick(60);
  const status = await h.status();
  assert.equal(status.state, "degraded");
  assert.equal(status.detail, "Run exceeded its deadline");
});

test("an older overdue queued run degrades status but a completed failure stays visible", async (t) => {
  const h = freshStatusHarness(t);
  const queued = run(2, { status: "queued", conclusion: null, created_at: at(30), updated_at: at(30) });
  h.runs = [run(3, { status: "in_progress", conclusion: null, created_at: at(55), run_started_at: at(55) }), queued,
    run(1, { created_at: at(0), updated_at: at(5) })];
  await h.tick(60);
  assert.equal((await h.status()).state, "degraded");
  h.runs = [h.runs[0], queued, run(1, { conclusion: "failure", created_at: at(0), updated_at: at(5) })];
  h.success = [run(0, { created_at: at(-5), updated_at: at(-1) })];
  await h.tick(61);
  const status = await h.status();
  assert.equal(status.state, "outage");
  assert.equal(status.detail, "Workflow disabled or last completed run failed");
});

test("known ghost queues do not degrade public status", async (t) => {
  const target = "Internship-Watcher/internship-watcher:pipeline.yml";
  const h = harness({ TARGETS: target, TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
  t.mock.method(Date, "now", () => h.now);
  h.runs = [run(5, { created_at: at(55), updated_at: at(58) }),
    run(47900841441, { status: "queued", conclusion: null, created_at: "2026-12-07T19:20:13Z" })];
  await h.tick(60);
  const status = (await (await worker.fetch(new Request("https://monitor.test/status.json"), h.env)).json()).components[0];
  assert.equal(status.state, "operational");
});

test("status uses the most recently completed run, not the most recently created one", async (t) => {
  const h = freshStatusHarness(t);
  // Newest first by creation: run 3 was cancelled while run 2 was still running.
  const cancelled = run(3, { conclusion: "cancelled", created_at: at(52), updated_at: at(58) });
  h.runs = [run(4, { status: "pending", conclusion: null, created_at: at(58), updated_at: at(58) }), cancelled,
    run(2, { status: "in_progress", conclusion: null, created_at: at(48), run_started_at: at(48) }),
    run(1, { created_at: at(38), updated_at: at(46) })];
  await h.tick(60);
  assert.equal((await h.status()).state, "outage", "the cancellation is still the latest completion");
  h.runs = [h.runs[0], cancelled, run(2, { created_at: at(48), updated_at: at(62) }), h.runs[3]];
  await h.tick(63);
  const status = await h.status();
  assert.equal(status.state, "operational");
  assert.equal(status.detail, "Run pending; last completed run succeeded");
  h.runs = [h.runs[0], run(3, { conclusion: "failure", created_at: at(52), updated_at: at(66) }), h.runs[2], h.runs[3]];
  await h.tick(67);
  assert.equal((await h.status()).state, "outage", "a failure that completes last stays visible");
});

// ---- Alert wording (Discord #alerts) ----
const REPO = "Internship-Watcher/internship-watcher";
const LEGACY = "avyukthNarra/internship-watcher-discord";

test("friendly names live in one exported map; unknown targets keep their label", () => {
  assert.equal(displayName(REPO, "pipeline.yml"), "Pipeline");
  assert.equal(displayName(REPO, "postings.yml"), "Website postings refresh");
  assert.equal(displayName(LEGACY, "watch.yml"), "Discord bot (legacy)");
  // Owner moves (the repo moved orgs on Dec 14) keep the friendly name.
  assert.equal(displayName("someone-else/internship-watcher", "pipeline.yml"), "Pipeline");
  assert.equal(ALERT_NAMES.sources, "Job sources");
  assert.equal(ALERT_NAMES.config, "Alert Worker config");
  assert.equal(displayName("a/b", "watch.yml"), null);
  const names = parseTargets({ TARGETS: `${REPO}:pipeline.yml,a/b:custom.yml` }).targets.map((t) => t.name);
  assert.deepEqual(names, ["Pipeline", "b/custom.yml"]);
});

function lifecycle(target, extra = {}) {
  return harness({ TARGETS: target, TARGET_CONFIG: JSON.stringify({ [target]: { dispatch: true } }),
    SOURCE_HEALTH_ENABLED: "false", ...extra });
}

for (const [target, name] of [[`${REPO}:pipeline.yml`, "Pipeline"], [`${REPO}:postings.yml`, "Website postings refresh"],
  [`${LEGACY}:watch.yml`, "Discord bot (legacy)"]]) {
  test(`${name}: problem, hourly still-failing and resolved messages read plainly`, async () => {
    const h = lifecycle(target);
    h.dispatchStatus = 500;
    // Keep the schedule/freshness checks quiet so only the dispatch incident shows.
    const keepFresh = (m) => { h.fresh(m); h.schedule = [run(9, { created_at: new Date(BASE + m * MIN).toISOString() })]; };
    for (const m of [0, 10, 20, 30, 40, 50, 60, 70]) { keepFresh(m); await h.tick(m); }
    h.dispatchStatus = 204;
    for (const m of [80, 90]) { keepFresh(m); await h.tick(m); }
    const reason = "couldn't start the run (GitHub API error, HTTP 500)";
    assert.deepEqual(h.messages, [
      `🔴 Problem: **${name}**: ${reason}`,
      `⏰ Still failing: **${name}**: ${reason} — for 1 h 10 min so far`,
      `✅ Resolved: **${name}**: ${reason} — cleared after 1 h 20 min`,
    ]);
  });
}

test("failed run alert names the outcome and keeps the run link", async () => {
  const h = lifecycle(`${REPO}:pipeline.yml`);
  h.runs = [run(3), run(2, { conclusion: "timed_out", updated_at: new Date(BASE - MIN).toISOString() })];
  h.schedule = [run(3)];
  await h.tick(); await h.tick(10);
  assert.deepEqual(h.messages, ["🔴 Problem: **Pipeline**: run timed out — https://github.com/Internship-Watcher/internship-watcher/actions/runs/2"]);
});

test("schedule and freshness reasons are plain English", async () => {
  const h = lifecycle(`${LEGACY}:watch.yml`, { TARGET_CONFIG: JSON.stringify({ [`${LEGACY}:watch.yml`]: { dispatch: false } }) });
  h.runs = [run(1, { updated_at: new Date(BASE - 90 * MIN).toISOString(), created_at: new Date(BASE - 95 * MIN).toISOString() })];
  h.schedule = [run(1, { created_at: new Date(BASE - 95 * MIN).toISOString() })];
  const { problems } = await h.tick();
  const since = Math.floor((BASE - 95 * MIN) / 1000);
  assert.deepEqual(problems.sort(), [
    "**Discord bot (legacy)**: hasn't run on schedule since <t:" + since + ":f>",
    "**Discord bot (legacy)**: no successful run in 1 h 30 min",
  ]);
  h.schedule = [];
  assert.ok((await h.tick(1)).problems.includes("**Discord bot (legacy)**: hasn't run on schedule (GitHub has none on record)"));
});

test("Job sources: problem and resolved messages", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  const since = (BASE - 6 * 60 * MIN) / 1000;
  await health(h, { "https://boards.example/acme": { ok: false, failing_since: since },
    "workday:laptop-results": { ok: false, laptop_unavailable_since: (BASE - 30 * MIN) / 1000 } });
  await h.tick(); await h.tick(10);
  await health(h, { "https://boards.example/acme": { ok: true }, "workday:laptop-results": { ok: true } }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  const reason = `https://boards.example/acme has been down since <t:${since}:f>`;
  const laptop = "laptop Workday results are stale or missing";
  // This health report has no job-data numbers; those are covered by the Job data tests.
  assert.deepEqual(h.messages.filter((m) => m.includes("**Job sources**")).sort(), [
    `✅ Resolved: **Job sources**: ${laptop} — cleared after 20 min`,
    `✅ Resolved: **Job sources**: ${reason} — cleared after 20 min`,
    `🔴 Problem: **Job sources**: ${laptop}`,
    `🔴 Problem: **Job sources**: ${reason}`,
  ].sort());
});

test("Job sources: missing health report reads plainly", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true" });
  await h.tick(); await h.tick(10);
  assert.deepEqual(h.messages, ["🔴 Problem: **Job sources**: the pipeline hasn't reported source health in 30+ min"]);
});

test("Alert Worker config: problem message", async () => {
  const h = harness({ TARGETS: "not a target", TARGET_CONFIG: "{}" });
  await h.tick(); await h.tick(10);
  assert.deepEqual(h.messages.sort(), [
    "🔴 Problem: **Alert Worker config**: TARGETS has an entry that isn't owner/repo:workflow.yml",
    "🔴 Problem: **Alert Worker config**: no valid targets to monitor",
  ]);
});

test("notifications queued before this wording change still deliver sensibly", () => {
  const legacy = "**b/watch.yml**: failure — https://github.com/a/b/actions/runs/2";
  assert.equal(formatNotification({ kind: "Alert", message: legacy }), `🔴 Problem: ${legacy}`);
  assert.equal(formatNotification({ kind: "Reminder", message: legacy }), `⏰ Still failing: ${legacy}`);
  assert.equal(formatNotification({ kind: "All clear", message: legacy }),
    "✅ Resolved: **b/watch.yml** recovered — https://github.com/a/b/actions/runs/2");
});

test("formatted alerts stay capped, keep links, and never ping anyone", async () => {
  const long = formatNotification({ kind: "Alert", name: "Job sources", reason: "x".repeat(5000) });
  assert.equal(long.length, 1950);
  const h = harness();
  const inner = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (input, options = {}) => {
    if (new URL(input).hostname === "discord.test") bodies.push(JSON.parse(options.body));
    return inner(input, options);
  };
  h.dispatchStatus = 500;
  await h.tick(); await h.tick(10);
  assert.deepEqual(bodies[0].allowed_mentions, { parse: [] });
  assert.equal(bodies[0].flags, 4);
});

// ---- Job data sanity checks (runs that succeed but leave the data wrong) ----
const HOURS = 60 * MIN;
const GOOD_DATA = { open_jobs: 800, open_jobs_24h_max: 900,
  newest_first_seen: (BASE - HOURS) / 1000, postings_snapshot_at: (BASE - 12 * HOURS) / 1000 };
async function healthData(h, data, at = h.now, sources = { board: { ok: true } }) {
  const body = { last_completed_scan: at / 1000, sources, ...(data === undefined ? {} : { data }) };
  return worker.fetch(new Request("https://monitor.test/health", { method: "POST",
    headers: { Authorization: "Bearer test-health-token", "Content-Type": "application/json" },
    body: JSON.stringify(body) }), h.env);
}
function dataHarness() {
  return harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
}

const SHIELD = "https://api.lever.co/v0/postings/shieldai?mode=json";
const LAPTOP_BOARD = "https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/External/jobs";
const quiet = (hours, observed = BASE) => ({
  ok: true, empty_since: (BASE - hours * HOURS) / 1000, raw_scan_at: observed / 1000,
});

test("quiet board confirms after 72 h of evidence and resolves only after observed postings", async () => {
  const h = dataHarness();
  await healthData(h, GOOD_DATA, BASE, { [SHIELD]: quiet(72, BASE - MIN) });
  assert.deepEqual((await h.tick()).problems, []);
  await healthData(h, GOOD_DATA, BASE + 10 * MIN, { [SHIELD]: quiet(72) });
  h.fresh(10);
  assert.deepEqual((await h.tick(10)).problems, [
    `**Job sources**: Shield AI's board has returned no postings since <t:${quiet(72).empty_since}:f>`,
  ]);
  assert.deepEqual(h.messages, []);
  h.fresh(20); await h.tick(20);
  assert.equal(h.messages.length, 1);
  await healthData(h, GOOD_DATA, BASE + 30 * MIN, { [SHIELD]: { ok: true } });
  h.fresh(30); await h.tick(30); h.fresh(40); await h.tick(40);
  assert.equal(h.messages.length, 1);
  await healthData(h, GOOD_DATA, BASE + 50 * MIN, {
    [SHIELD]: { ...quiet(72, BASE + 50 * MIN), empty_since: 0 },
  });
  h.fresh(50); await h.tick(50); h.fresh(60); await h.tick(60);
  assert.match(h.messages.at(-1), /Resolved:.*Shield AI/);
});

test("each list uses 5 h, and optional malformed evidence stays silent", async () => {
  const h = dataHarness();
  const repo = "https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/listings.json";
  const other = "https://raw.githubusercontent.com/vanshb03/Summer2027-Internships/dev/listings.json";
  assert.equal((await healthData(h, GOOD_DATA, BASE, {
    [repo]: { ...quiet(5), empty_grace_hours: 5 },
    [other]: { ...quiet(4), empty_grace_hours: 5 },
    [SHIELD]: { ...quiet(72), raw_scan_at: "unknown" },
    [LAPTOP_BOARD]: { ...quiet(72), skipped: true },
  })).status, 204);
  const result = await h.tick();
  assert.deepEqual(result.problems, [
    `**Job sources**: SimplifyJobs has returned no postings since <t:${quiet(5).empty_since}:f>`,
  ]);
  assert.equal(result.monitorOk, true);
});

test("quiet boards keep individual incidents and deliver a single alert for more than ten", async () => {
  const h = dataHarness();
  const sources = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [
    `https://api.lever.co/v0/postings/board-${i}`, quiet(73),
  ]));
  await healthData(h, GOOD_DATA, BASE, sources);
  assert.equal((await h.tick()).problems.length, 11);
  h.discordStatus = 500;
  h.fresh(10); await h.tick(10);
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0], /11 company boards have returned no postings/);
  assert.equal(Object.keys(h.data.get("state").incidents).length, 11);
  h.restart(); h.discordStatus = 204;
  h.fresh(20); await h.tick(20);
  assert.deepEqual(h.messages, [h.messages[0], h.messages[0]]);
  const recovered = Object.fromEntries(Object.keys(sources).map(source => [
    source, { ...quiet(73, BASE + 30 * MIN), empty_since: 0 },
  ]));
  await healthData(h, GOOD_DATA, BASE + 30 * MIN, recovered);
  h.fresh(30); await h.tick(30); h.fresh(40); await h.tick(40);
  assert.equal(h.messages.length, 3);
  assert.match(h.messages.at(-1), /Resolved:.*11 company boards are returning postings again/);
});

test("a quiet source recovers across ticks that could not check it", async () => {
  const h = dataHarness();
  await healthData(h, GOOD_DATA, BASE, { [SHIELD]: quiet(73) });
  await h.tick(); h.fresh(10); await h.tick(10);
  assert.equal(h.messages.length, 1);
  for (const [minute, scanned] of [[20, true], [30, false], [40, false], [50, true]]) {
    await healthData(h, GOOD_DATA, BASE + minute * MIN, { [SHIELD]: scanned
      ? { ...quiet(73, BASE + minute * MIN), empty_since: 0 } : { ok: true } });
    h.fresh(minute); await h.tick(minute);
    if (minute < 50) assert.equal(h.messages.length, 1);
  }
  assert.equal(h.messages.length, 2);
  assert.match(h.messages.at(-1), /Resolved:.*Shield AI/);
});

test("one scan with postings does not resolve a quiet source that empties again", async () => {
  const h = dataHarness();
  await healthData(h, GOOD_DATA, BASE, { [SHIELD]: quiet(73) });
  await h.tick(); h.fresh(10); await h.tick(10);
  assert.equal(h.messages.length, 1);
  const at = (minute, emptySince) => ({ ok: true, raw_scan_at: (BASE + minute * MIN) / 1000, empty_since: emptySince });
  for (const [minute, record] of [[20, at(20, 0)], [30, { ok: true }], [40, at(40, (BASE + 40 * MIN) / 1000)],
    [50, at(50, (BASE + 40 * MIN) / 1000)]]) {
    await healthData(h, GOOD_DATA, BASE + minute * MIN, { [SHIELD]: record });
    h.fresh(minute); await h.tick(minute);
  }
  assert.equal(h.messages.length, 1);
});

test("healthy default histories complete coverage across consecutive ticks", async () => {
  const h = withHeartbeat(dataHarness());
  h.env.TARGETS = ""; h.env.TARGET_CONFIG = "{}";
  const inner = globalThis.fetch;
  let histories;
  globalThis.fetch = (input, options) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/runs")) return inner(input, options);
    h.requests.push(url.href);
    const workflow = url.pathname.split("/").at(-2);
    const { status, event, page, per_page: size } = Object.fromEntries(url.searchParams);
    const runs = histories[workflow].filter((r) =>
      (!status || status === r.status || status === r.conclusion) && (!event || event === r.event));
    const start = (Number(page) - 1) * Number(size);
    return Response.json({ total_count: runs.length, workflow_runs: runs.slice(start, start + Number(size)) });
  };
  const results = [];
  for (const minute of [0, 10, 20]) {
    const recent = (id, age = 0) => run(id, { created_at: at(minute - age), updated_at: at(minute - age) });
    histories = Object.fromEntries(["pipeline.yml", "watch.yml", "postings.yml", "website.yml", "test.yml"].map((name) =>
      [name, ["pipeline.yml", "watch.yml"].includes(name)
        ? Array.from({ length: 432 }, (_, i) => recent(1000 + minute / 10 - i, 10 * i))
        : [recent(1)]]));
    h.requests.length = 0; h.pings.length = 0;
    await healthData(h, GOOD_DATA, BASE + minute * MIN);
    const result = await h.tick(minute);
    results.push({ monitorOk: result.monitorOk, problems: result.problems, heartbeat: h.pings.at(-1).url });
    assert.ok(h.requests.length + h.pings.length + 2 <= 50);
  }
  assert.deepEqual({ results, messages: h.messages }, {
    results: Array.from({ length: 3 }, () => ({ monitorOk: true, problems: [], heartbeat: h.env.HEALTHCHECK_URL })),
    messages: [],
  });
  // Older pending work is checked with a status filter for each in-flight state.
  for (const workflow of ["pipeline.yml", "watch.yml"]) {
    const reads = h.requests.map((u) => new URL(u)).filter((url) => url.pathname.endsWith(`/${workflow}/runs`));
    assert.deepEqual(reads.map((url) => url.searchParams.get("status")).filter((s) => s && s !== "success").sort(),
      ["in_progress", "pending", "queued", "requested", "waiting"]);
    assert.equal(reads.filter((url) => !url.searchParams.has("status") && !url.searchParams.has("event")).length, 3);
  }
});

for (const oldStuck of [false, true]) {
  test(`full default histories ${oldStuck ? "find an older stuck run within an hour" : "stay healthy for six ticks"}`, async (t) => {
    const h = withHeartbeat(dataHarness());
    h.env.TARGETS = ""; h.env.TARGET_CONFIG = "{}";
    const inner = globalThis.fetch;
    const old = run(42, { status: "requested", conclusion: null, created_at: at(-30 * 24 * 60) });
    let histories;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/actions/runs/42/attempts/1")) {
        h.requests.push(url.href);
        return Response.json(old);
      }
      if (!url.pathname.endsWith("/runs")) return inner(input, options);
      h.requests.push(url.href);
      const workflow = url.pathname.split("/").at(-2);
      const { status, event, page, per_page: size } = Object.fromEntries(url.searchParams);
      const runs = histories[workflow].filter((r) =>
        (!status || status === r.status || status === r.conclusion) && (!event || event === r.event));
      const start = (Number(page) - 1) * Number(size);
      return Response.json({ total_count: runs.length, workflow_runs: runs.slice(start, start + Number(size)) });
    };
    const counts = [];
    const results = [];
    for (const minute of [0, 10, 20, 30, 40, 50]) {
      histories = Object.fromEntries(Object.entries({
        "pipeline.yml": [2500, 10], "watch.yml": [2500, 10],
        "postings.yml": [201, 720], "website.yml": [201, 144], "test.yml": [201, 144],
      }).map(([name, [size, gap]]) => [name, Array.from({ length: size }, (_, i) =>
        run(10000 + minute - i, { created_at: at(minute - i * gap), updated_at: at(minute - i * gap) }))]));
      if (oldStuck) histories["test.yml"].push(old);
      h.requests.length = 0; h.pings.length = 0;
      await healthData(h, GOOD_DATA, BASE + minute * MIN);
      const result = await h.tick(minute);
      const count = h.requests.length + h.pings.length + 2;
      assert.ok(count <= 50, `minute ${minute}: ${count} requests`);
      counts.push(count);
      results.push({ ...result, heartbeat: h.pings.at(-1).url });
      if (minute === 20) h.restart();
    }
    t.diagnostic(`request counts including heartbeat, Durable Object and health: ${counts.join(", ")}`);
    if (oldStuck) assert.ok(h.messages.some((message) => message.includes("runs/42")));
    else assert.deepEqual(h.messages, []);
    assert.ok(results.every(({ monitorOk }) => monitorOk));
    assert.ok(results.every(({ problems }) => !problems.some((p) => p.includes("couldn't read all workflow runs"))));
    assert.ok(results.every(({ heartbeat }) => heartbeat === h.env.HEALTHCHECK_URL));
  });
}

function interruptHistory(h) {
  const inner = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    const url = new URL(input);
    if (h.interrupted && url.pathname.endsWith("/runs") && url.searchParams.get("page") === "2" &&
        !url.searchParams.has("status")) return new Response(null, { status: 503 });
    return inner(input, options);
  };
  h.pages = [Array.from({ length: 100 }, (_, i) => run(1000 + i, { conclusion: "skipped" })), []];
  h.interrupted = true;
  return h;
}

test("stale success alerts and legacy freshness recovers during incomplete history", async (t) => {
  t.mock.method(console, "warn", () => {});
  const h = interruptHistory(harness());
  h.runs = [run(1, { updated_at: at(-40), created_at: at(-40), event: "workflow_dispatch" })];
  const first = await h.tick();
  assert.ok(first.problems.some((p) => p.includes("no successful run in 40 min")), first.problems.join("\n"));
  await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("no successful run in 50 min")));
  const state = h.data.get("state");
  const key = `${TARGET}/freshness`;
  state.incidents[key].scope = `${TARGET}/runs`; // Stored by f0951193.
  h.data.set("state", state); h.restart();
  for (const minute of [20, 30]) {
    h.fresh(minute, { event: "workflow_dispatch" });
    const result = await h.tick(minute);
    assert.equal(result.monitorOk, false);
    assert.ok(!result.problems.some((p) => /successful run|hasn't run on schedule/.test(p)));
  }
  assert.equal(h.data.get("state").incidents[key].closedAt, BASE + 30 * MIN);
  assert.ok(h.messages.some((m) => m.startsWith("✅") && m.includes("no successful run")));
});

test("unavailable freshness evidence leaves a stored freshness incident quiet and open", async () => {
  const h = interruptHistory(harness());
  const inner = globalThis.fetch;
  globalThis.fetch = (input, options) => new URL(input).searchParams.get("status") === "success"
    ? new Response(null, { status: 503 }) : inner(input, options);
  const key = `${TARGET}/freshness`;
  h.data.set("state", { incidents: { [key]: {
    scope: `${TARGET}/runs`, message: "no successful run in 1 h", firstSeen: BASE - 90 * MIN,
    confirmed: true, healthySince: null, lastSent: BASE - 60 * MIN, sequence: 1, outbox: [],
  } } });
  const result = await h.tick();
  assert.equal(result.monitorOk, false);
  assert.ok(!result.problems.some((p) => p.includes("no successful run")));
  assert.equal(h.data.get("state").incidents[key].healthySince, null);
  assert.deepEqual(h.messages, []);
});

test("partial coverage stays quiet and alerts on the third consecutive tick", async () => {
  const h = withHeartbeat(interruptHistory(harness()));
  for (const [minute, interrupted, alerted] of [[0, true, false], [10, true, false], [20, false, false],
    [30, true, false], [40, true, false], [50, true, true]]) {
    h.interrupted = interrupted; h.fresh(minute);
    const result = await h.tick(minute);
    assert.equal(result.monitorOk, !interrupted);
    assert.equal(h.data.get("state").targetStatus[TARGET].runState, interrupted ? "unknown" : "operational");
    assert.equal(h.messages.length, alerted ? 1 : 0);
    assert.equal(h.pings.at(-1).url, h.env.HEALTHCHECK_URL + (alerted ? "/fail" : ""));
    if (minute === 40) h.restart();
  }
  assert.match(h.messages[0], /couldn't read all workflow runs/);
});

test("a small reserve leaves reads room and excess new alerts stay durable", async () => {
  const h = withHeartbeat(dataHarness());
  h.env.TARGETS = ""; h.env.TARGET_CONFIG = "{}";
  const sources = Object.fromEntries(Array.from({ length: 5 }, (_, i) =>
    [`board-${i}`, { ok: false, failing_since: (BASE - 6 * HOURS) / 1000 }]));
  await healthData(h, GOOD_DATA, BASE, sources);
  await h.tick();
  assert.equal(h.messages.length, 0);

  await healthData(h, GOOD_DATA, BASE + 10 * MIN, sources);
  h.requests.length = 0; h.pings.length = 0; h.fresh(10);
  h.pages = Array.from({ length: 5 }, (_, page) =>
    Array.from({ length: 100 }, (_, i) => run(1000 + page * 100 + i)));
  assert.equal((await h.tick(10)).deliveryOk, false);
  const sent = h.messages.length;
  assert.ok(sent > 0 && sent < 5, `sent ${sent} new alerts while history used the read budget`);
  assert.equal(h.requests.length + h.pings.length + 2, 50);
  assert.equal(Object.values(h.data.get("state").incidents).flatMap((i) => i.outbox).length, 5 - sent);
  h.restart(); h.pages = null; h.fresh(20);
  assert.equal((await h.tick(20)).deliveryOk, true);
  assert.equal(new Set(h.messages).size, 5);
});

test("delivery can use spare read slots beyond the new-alert reserve", async () => {
  const h = harness();
  h.runs.push(...Array.from({ length: 5 }, (_, i) => run(100 + i, { conclusion: "failure" })));
  await h.tick();
  assert.equal(h.messages.length, 0);
  assert.equal((await h.tick(10)).deliveryOk, true);
  assert.equal(h.messages.length, 5);
});

test("a full alert backlog and every default target stay inside 50 subrequests", async () => {
  const h = dataHarness();
  h.env.TARGETS = ""; h.env.TARGET_CONFIG = "{}";
  await healthData(h, GOOD_DATA, BASE);
  await h.tick();
  const state = h.data.get("state");
  for (let i = 0; i < 60; i++) {
    state.incidents[`backlog/${i}`] = { scope: "none", message: "m", firstSeen: BASE, confirmed: true,
      healthySince: null, lastSent: BASE, sequence: 1,
      outbox: [{ id: `backlog/${i}`, kind: "Alert", message: "m", createdAt: BASE }] };
  }
  h.data.set("state", state); h.restart();
  h.requests = []; h.fresh(10);
  await h.tick(10);
  // Busy targets page through run history, which can add about six more GitHub requests.
  assert.ok(h.requests.length <= 43, `subrequests: ${h.requests.length}`);
});

test("399 recent runs per default target and a backlog stay within 50 requests", async (t) => {
  const h = withHeartbeat(dataHarness());
  h.env.TARGETS = ""; h.env.TARGET_CONFIG = "{}";
  await healthData(h, GOOD_DATA);
  const incidents = {};
  for (let i = 0; i < 60; i++) incidents[`backlog/${i}`] = {
    scope: "none", message: "m", firstSeen: BASE, confirmed: true,
    healthySince: null, lastSent: BASE, sequence: 1,
    outbox: [{ id: `backlog/${i}`, kind: "Alert", message: "m", createdAt: BASE }],
  };
  h.data.set("state", { incidents, lastTick: null, result: null });
  h.pages = Array.from({ length: 4 }, (_, page) =>
    Array.from({ length: page === 3 ? 99 : 100 }, (_, i) => run(1000 + page * 100 + i)));
  const result = await h.tick();
  const requests = h.requests.length + h.pings.length;
  t.diagnostic(`${requests} outgoing fetches, ${requests + 2} budgeted calls including Durable Object and health`);
  const firstPages = h.requests.map((u) => new URL(u)).filter((url) =>
    url.pathname.endsWith("/runs") && url.searchParams.get("per_page") === "100" &&
    url.searchParams.get("page") === "1" && !url.searchParams.has("status"));
  assert.equal(new Set(firstPages.map((url) => url.pathname)).size, 5);
  // The scheduled entry point also calls the Durable Object, which reads health from storage.
  assert.ok(requests + 2 <= 50, `outgoing fetches: ${requests}, plus Durable Object and health calls`);
  assert.equal(h.requests.filter((u) => u.endsWith("/dispatches")).length, 3);
  assert.equal(h.messages.length, 14);
  assert.ok(h.requests.some((u) => u.includes("per_page=100&page=3")));
  assert.equal(result.monitorOk, false);
  assert.ok(result.problems.some((p) => p.includes("request limit") && p.includes("incomplete")));
  assert.equal(h.data.get("state").result.monitorOk, false);
  assert.ok(h.pings.at(-1).url.endsWith("/fail"));
});

test("source drops confirm independently with a minimum baseline of 50 and recover at half", async () => {
  const { h, first } = await dataLifecycle({
    open_jobs_by_source: { workday: 210, lever: 0, ashby: 0, jobright: 25, private: 0 },
    open_jobs_by_source_24h_max: { workday: 814, lever: 49, ashby: 50, jobright: 50, private: 60 },
  }, {
    ...GOOD_DATA, open_jobs_by_source: { workday: 407, ashby: 25 },
    open_jobs_by_source_24h_max: { workday: 407, ashby: 25 },
  });
  assert.deepEqual(first.problems, [
    "**Job data**: Ashby open jobs fell by more than half in 24 h (50 → 0)",
    "**Job data**: Workday open jobs fell by more than half in 24 h (814 → 210)",
  ]);
  assert.equal(h.messages.length, 4);
  assert.match(h.messages.at(-1), /Resolved:.*Workday/);
});

test("laptop outage suppresses both Workday checks and leaves other sources visible", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA,
    open_jobs_by_source: { workday: 0, ashby: 12 },
    open_jobs_by_source_24h_max: { workday: 814, ashby: 80 },
  }, BASE, {
    [LAPTOP_BOARD]: quiet(73),
    [SHIELD]: quiet(73),
    "workday:laptop-results": { ok: false, laptop_unavailable_since: BASE / 1000 },
  });
  const result = await h.tick();
  assert.equal(result.problems.length, 3);
  assert.ok(result.problems.some(problem => problem.includes("laptop Workday results")));
  assert.ok(result.problems.some(problem => problem.includes("Shield AI")));
  assert.ok(result.problems.some(problem => problem.includes("Ashby open jobs")));
});
// Problem on the confirming tick (10), then good data from 20 and Resolved on 30.
async function dataLifecycle(bad, good = GOOD_DATA) {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, ...bad });
  const first = await h.tick();
  await h.tick(10);
  await healthData(h, good, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  return { h, first };
}

test("healthy job data raises nothing", async () => {
  const h = dataHarness();
  await healthData(h, GOOD_DATA);
  const result = await h.tick();
  assert.deepEqual(result.problems, []);
  assert.equal(result.monitorOk, true);
});

test("Job data: zero open jobs alerts, confirms on the next tick and resolves", async () => {
  const { h, first } = await dataLifecycle({ open_jobs: 0 });
  assert.deepEqual(first.problems, ["**Job data**: 0 open jobs on the site"]);
  assert.deepEqual(h.messages, [
    "🔴 Problem: **Job data**: 0 open jobs on the site",
    "✅ Resolved: **Job data**: 0 open jobs on the site — cleared after 20 min",
  ]);
});

test("Job data: open jobs falling by more than half in 24 h alerts and resolves", async () => {
  const { h } = await dataLifecycle({ open_jobs: 999, open_jobs_24h_max: 2000 }, { ...GOOD_DATA, open_jobs: 1000 });
  assert.deepEqual(h.messages, [
    "🔴 Problem: **Job data**: open jobs fell by more than half in 24 h (2,000 → 999)",
    "✅ Resolved: **Job data**: open jobs fell by more than half in 24 h (2,000 → 999) — cleared after 20 min",
  ]);
  const half = dataHarness();
  await healthData(half, { ...GOOD_DATA, open_jobs: 1000, open_jobs_24h_max: 2000 });
  assert.deepEqual((await half.tick()).problems, []);
});

test("Job data: no new job first seen in 24 h alerts and resolves", async () => {
  const newest = BASE - 24 * HOURS;
  const { h } = await dataLifecycle({ newest_first_seen: newest / 1000 });
  const reason = `no new jobs in 24 h (newest first seen <t:${newest / 1000}:f>)`;
  assert.deepEqual(h.messages, [`🔴 Problem: **Job data**: ${reason}`,
    `✅ Resolved: **Job data**: ${reason} — cleared after 20 min`]);
  const recent = dataHarness();
  await healthData(recent, { ...GOOD_DATA, newest_first_seen: (newest + MIN) / 1000 });
  assert.deepEqual((await recent.tick()).problems, []);
});

test("Job data: postings snapshot older than 36 h alerts before the site's 48 h cut-off", async () => {
  const at = BASE - 36 * HOURS;
  const { h } = await dataLifecycle({ postings_snapshot_at: at / 1000 });
  const reason = `website postings snapshot hasn't refreshed since <t:${at / 1000}:f> (the site turns pay/sponsorship filters off at 48 h)`;
  assert.deepEqual(h.messages, [`🔴 Problem: **Job data**: ${reason}`,
    `✅ Resolved: **Job data**: ${reason} — cleared after 20 min`]);
  const fresh = dataHarness();
  await healthData(fresh, { ...GOOD_DATA, postings_snapshot_at: (at + MIN) / 1000 });
  assert.deepEqual((await fresh.tick()).problems, []);
});

test("Job data: a missing number is unknown, never data-wrong, and cannot clear an open incident", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, open_jobs: 0 });
  await h.tick(); await h.tick(10);
  assert.deepEqual(h.messages, ["🔴 Problem: **Job data**: 0 open jobs on the site"]);
  // A failed read (null), an invalid value and a missing field are all unknown.
  await healthData(h, { open_jobs: null, open_jobs_24h_max: null, newest_first_seen: "soon" }, BASE + 20 * MIN);
  h.fresh(20); const result = await h.tick(20);
  assert.equal(result.monitorOk, false);
  assert.deepEqual(result.problems.sort(), [
    "**Job data**: can't check for new jobs (the pipeline didn't report it)",
    "**Job data**: can't check open jobs (the pipeline didn't report it)",
    "**Job data**: can't check the website postings snapshot (the pipeline didn't report it)",
  ]);
  h.fresh(30); await h.tick(30);
  assert.ok(!h.messages.some((m) => m.startsWith("✅")), "unknown data must not resolve the zero-jobs incident");
  assert.ok(!h.messages.some((m) => /no new jobs|snapshot hasn't/.test(m)));
});

test("Job data: an older pipeline without data numbers raises one 'can't check' incident", async () => {
  const h = dataHarness();
  assert.equal((await healthData(h, undefined)).status, 204);
  const result = await h.tick();
  assert.deepEqual(result.problems, ["**Job data**: can't check job data (the pipeline didn't report it)"]);
  assert.equal(result.monitorOk, false);
  await h.tick(10);
  await healthData(h, GOOD_DATA, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  assert.deepEqual(h.messages, [
    "🔴 Problem: **Job data**: can't check job data (the pipeline didn't report it)",
    "✅ Resolved: **Job data**: can't check job data (the pipeline didn't report it) — cleared after 20 min",
  ]);
});

test("Job data: health intake accepts but does not trust odd data values", async () => {
  const h = dataHarness();
  assert.equal((await healthData(h, { open_jobs: "lots", open_jobs_24h_max: -1 })).status, 204);
  assert.equal((await healthData(h, [1, 2], BASE + MIN)).status, 204);
  assert.equal(ALERT_NAMES.data, "Job data");
});


test("Website workflow has a checks name", () => {
  assert.equal(displayName("Internship-Watcher/internship-watcher", "website.yml"), "Website checks");
});

test("Job data: a worsening drop stays open through zero and below-half counts", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: 2000 });
  await h.tick(); await h.tick(10);
  await healthData(h, { ...GOOD_DATA, open_jobs: 0, open_jobs_24h_max: 2000 }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  assert.deepEqual(h.messages, [
    "🔴 Problem: **Job data**: open jobs fell by more than half in 24 h (2,000 → 400)",
    "🔴 Problem: **Job data**: 0 open jobs on the site",
  ]);
  await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: 2000 }, BASE + 40 * MIN);
  h.fresh(40); await h.tick(40); h.fresh(50); await h.tick(50);
  assert.ok(!h.messages.some(m => m.includes("Resolved") && m.includes("fell by")));
  await healthData(h, { ...GOOD_DATA, open_jobs: 1000, open_jobs_24h_max: 2000 }, BASE + 60 * MIN);
  h.fresh(60); await h.tick(60);
  assert.ok(!h.messages.some(m => m.includes("Resolved") && m.includes("fell by")));
  h.fresh(70); await h.tick(70);
  assert.equal(h.messages.filter(m => m.includes("Resolved") && m.includes("fell by")).length, 1);
});

test("Job data: missing or invalid baseline interrupts drop recovery", async () => {
  for (const max of [undefined, null, -1, "2000"]) {
    const h = dataHarness();
    await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: 2000 });
    await h.tick(); await h.tick(10);
    await healthData(h, { ...GOOD_DATA, open_jobs: 1000, open_jobs_24h_max: 2000 }, BASE + 20 * MIN);
    h.fresh(20); await h.tick(20);
    await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: max }, BASE + 30 * MIN);
    h.fresh(30); const result = await h.tick(30);
    assert.equal(result.monitorOk, false);
    assert.ok(result.problems.some(m => m.includes("can't check") && m.includes("open jobs")));
    h.fresh(40); await h.tick(40);
    assert.ok(!h.messages.some(m => m.includes("Resolved") && m.includes("fell by")));
    assert.equal(h.messages.filter(m => m.includes("Problem") && m.includes("fell by")).length, 1);
    await healthData(h, { ...GOOD_DATA, open_jobs: 1000, open_jobs_24h_max: 2000 }, BASE + 50 * MIN);
    h.fresh(50); await h.tick(50);
    assert.ok(!h.messages.some(m => m.includes("Resolved") && m.includes("fell by")));
    h.fresh(60); await h.tick(60);
    assert.equal(h.messages.filter(m => m.includes("Resolved") && m.includes("fell by")).length, 1);
  }
});

test("Job data: zero without a baseline alerts once on the next tick", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, open_jobs: 0, open_jobs_24h_max: null });
  await h.tick(); await h.tick(10);
  assert.equal(h.messages.filter(m => m.includes("Problem") && m.includes("0 open jobs")).length, 1);
  assert.ok(!h.messages.some(m => m.includes("fell by")));
});


test("Job data: unavailable baseline leaves drop open without masking other checks", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: 2000 });
  await h.tick(); await h.tick(10);
  await healthData(h, { ...GOOD_DATA, open_jobs: 400, open_jobs_24h_max: null,
    newest_first_seen: (BASE - 25 * HOURS) / 1000 }, BASE + 20 * MIN);
  h.fresh(20); const result = await h.tick(20);
  assert.equal(result.monitorOk, false);
  assert.ok(result.problems.some(m => m.includes("can't check open jobs")));
  assert.ok(result.problems.some(m => m.includes("no new jobs")));
  h.fresh(30); await h.tick(30);
  assert.ok(!h.messages.some(m => m.includes("Resolved") && m.includes("fell by")));
  assert.equal(h.messages.filter(m => m.includes("Problem") && m.includes("fell by")).length, 1);
});

test("Job data: rolling peak remains the recovery reference across restart", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, open_jobs: 800, open_jobs_24h_max: 2000 });
  await h.tick(); await h.tick(10);
  h.restart();
  await healthData(h, { ...GOOD_DATA, open_jobs: 800, open_jobs_24h_max: 800 }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  assert.equal(h.messages.filter(m => m.includes("Resolved") && m.includes("fell by")).length, 0);
  await healthData(h, { ...GOOD_DATA, open_jobs: 1000, open_jobs_24h_max: 1000 }, BASE + 40 * MIN);
  h.fresh(40); await h.tick(40); h.fresh(50); await h.tick(50); h.fresh(60); await h.tick(60);
  assert.equal(h.messages.filter(m => m.includes("Resolved") && m.includes("fell by")).length, 1);
});

test("relapse cancels a failed recovery delivery and keeps the incident open", async () => {
  const h = harness(); h.dispatchStatus = 500;
  await h.tick(); await h.tick(10);
  h.dispatchStatus = 204; await h.tick(20);
  h.discordStatus = 503; h.fresh(30); await h.tick(30);
  assert.match(h.messages.at(-1), /Resolved/);
  h.dispatchStatus = 500; h.discordStatus = 204; h.fresh(40); await h.tick(40);
  const incident = h.data.get("state").incidents[`${TARGET}/dispatch`];
  assert.equal(incident.closedAt, undefined);
  assert.equal(incident.confirmed, true);
  assert.equal(h.messages.filter((m) => m.includes("Resolved")).length, 1);
  h.dispatchStatus = 204; h.fresh(50); await h.tick(50); h.fresh(60); await h.tick(60);
  assert.equal(h.messages.filter((m) => m.includes("Resolved")).length, 2);
});

test("latest completion among overlapping successes drives freshness and recovery", async (t) => {
  const h = freshStatusHarness(t);
  const newer = run(3, { created_at: at(20), updated_at: at(25) });
  const failure = run(2, { conclusion: "failure", created_at: at(10), updated_at: at(30) });
  const older = run(1, { created_at: at(0), updated_at: at(55) });
  h.runs = [newer, failure, older]; h.success = [newer];
  await h.tick(60); await h.tick(70); await h.tick(80); await h.tick(90);
  const status = await h.status();
  assert.equal(status.last_success_at, at(55));
  assert.equal(status.state, "operational");
  assert.ok(h.messages.some((m) => m.includes("Resolved") && m.includes("runs/2")));
});

test("stuck run beyond history stays open until its attempt is definitively complete", async () => {
  const h = harness({ TARGETS: "a/b:test.yml", TARGET_CONFIG: "{}" });
  const stuck = run(42, { status: "in_progress", conclusion: null, created_at: at(-60), run_started_at: at(-60) });
  h.runs = [run(43), stuck]; await h.tick(); await h.tick(10);
  h.runs = [run(44, { conclusion: "skipped", created_at: at(20), updated_at: at(20) })];
  h.directRun = stuck; await h.tick(20); await h.tick(30);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && m.includes("runs/42")));
  h.directStatus = 503; assert.equal((await h.tick(40)).monitorOk, false);
  await h.tick(50);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && m.includes("runs/42")));
  h.directStatus = 0; h.directRun = run(42, { created_at: at(-60), updated_at: at(55) });
  await h.tick(60); await h.tick(70);
  assert.ok(h.messages.some((m) => m.includes("Resolved") && m.includes("runs/42")));
});

test("eleven finished legacy stuck attempts clear during incomplete history", async () => {
  const h = interruptHistory(harness());
  const keys = Array.from({ length: 11 }, (_, i) => `${TARGET}/stuck/${i + 42}:1`);
  h.data.set("state", { lastTick: null, result: null, incidents: Object.fromEntries(keys.map((key) => [key, {
    scope: `${TARGET}/runs`, message: key, firstSeen: BASE - 60 * MIN, confirmed: true,
    healthySince: null, lastSent: BASE, sequence: 1, outbox: [],
  }])) });
  const inner = globalThis.fetch;
  const attempts = new Set();
  globalThis.fetch = (input, options) => {
    const match = /\/runs\/(\d+)\/attempts\/1$/.exec(new URL(input).pathname);
    if (!match) return inner(input, options);
    attempts.add(match[1]);
    return Response.json(run(Number(match[1]), { created_at: at(-90), updated_at: at(-20) }));
  };
  for (const minute of [0, 10, 20, 30, 40, 50]) {
    h.fresh(minute);
    assert.equal((await h.tick(minute)).monitorOk, false);
    if (minute === 10) h.restart();
  }
  assert.equal(attempts.size, 11);
  assert.ok(keys.every((key) => h.data.get("state").incidents[key].closedAt != null));
  assert.equal(h.messages.filter((message) => message.includes("Resolved")).length, 11);
});

test("hourly reminders from many failures never hold back a new alert", async () => {
  const h = harness();
  const incidents = {};
  // 84 open incidents fill all 14 slots of all six ticks in an hour with reminders.
  for (let i = 0; i < 84; i++) incidents[`source/board-${i}`] = {
    scope: "health-summary", firstSeen: BASE - 180 * MIN, lastSeen: BASE, seen: 2, sequence: 2, confirmed: true,
    message: `board ${i} failing`, closedAt: null, healthySince: null, lastSent: BASE - 60 * MIN,
    outbox: [{ id: `r${i}`, kind: "Reminder", message: `board ${i} failing`, createdAt: BASE - 10 * MIN, durationMs: 60 * MIN }] };
  incidents["source/new"] = { ...incidents["source/board-0"], message: "new problem", lastSent: null,
    outbox: [{ id: "new", kind: "Alert", message: "new problem", createdAt: BASE }] };
  h.data.set("state", { incidents, lastTick: null, result: null });
  await h.tick();
  assert.equal(h.messages.length, 14);
  assert.match(h.messages[0], /new problem/);
});

test("queued reminders are sent oldest first, so none is skipped forever", async () => {
  const h = harness();
  const incidents = {};
  for (let i = 0; i < 20; i++) incidents[`source/board-${i}`] = {
    scope: "health-summary", firstSeen: BASE - 180 * MIN, lastSeen: BASE, seen: 2, sequence: 2, confirmed: true,
    message: `board ${i} failing`, closedAt: null, healthySince: null, lastSent: BASE - 60 * MIN,
    outbox: [{ id: `r${i}`, kind: "Reminder", message: `board ${i} failing`, createdAt: BASE - (i + 1) * MIN, durationMs: 60 * MIN }] };
  h.data.set("state", { incidents, lastTick: null, result: null });
  await h.tick();
  assert.equal(h.messages.length, 14);
  assert.match(h.messages[0], /board 19 failing/);
  assert.ok(!h.messages.some((m) => /board 0 failing/.test(m)));
});

test("a removed board or workflow stops alerting without a false all-clear", async () => {
  const h = dataHarness();
  const open = (scope, message) => ({ scope, message, firstSeen: BASE - 180 * MIN, confirmed: true, healthySince: null,
    lastSent: BASE - 50 * MIN, sequence: 1, outbox: [] });
  const gone = ["source/https://gone.test/jobs", "quiet-source/https://gone.test/jobs", "a/b:source-doctor.yml/workflow-api"];
  const kept = ["source/https://kept.test/jobs", "data/new-jobs"];
  h.data.set("state", { lastTick: null, result: null, incidents: Object.fromEntries([...gone, ...kept].map((key) => [key, open("none", key)])) });
  h.restart();
  const down = { ok: false, failing_since: (BASE - 9 * HOURS) / 1000 };
  // An empty or stale report says nothing about which boards are configured.
  await healthData(h, GOOD_DATA, BASE, {});
  await h.tick();
  for (const minutes of [10, 20, 30, 40, 50]) {
    h.fresh(minutes);
    await healthData(h, GOOD_DATA, BASE + minutes * MIN, { "https://kept.test/jobs": down });
    await h.tick(minutes);
  }
  const { incidents } = h.data.get("state");
  for (const key of gone) assert.equal(incidents[key], undefined, key);
  assert.ok(incidents[kept[0]]);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && /gone|source-doctor/.test(m)));
  assert.ok(h.messages.filter((m) => m.includes("gone.test")).length <= 2, h.messages.join("\n"));
  assert.ok(!h.messages.some((m) => m.includes("source-doctor")));
});

test("a board missing from one report keeps its incident", async () => {
  const h = dataHarness();
  const key = "source/https://kept.test/jobs";
  const down = { ok: false, failing_since: (BASE - 9 * HOURS) / 1000 };
  await healthData(h, GOOD_DATA, BASE, { "https://kept.test/jobs": down }); await h.tick();
  h.fresh(10); await healthData(h, GOOD_DATA, BASE + 10 * MIN, { "https://kept.test/jobs": down }); await h.tick(10);
  h.fresh(20); await healthData(h, GOOD_DATA, BASE + 20 * MIN, { board: { ok: true } }); await h.tick(20);
  h.fresh(30); await healthData(h, GOOD_DATA, BASE + 30 * MIN, { "https://kept.test/jobs": down }); await h.tick(30);
  assert.equal(h.data.get("state").incidents[key].confirmed, true);
  assert.equal(h.messages.filter((m) => m.includes("kept.test")).length, 1);
});

const MB = 1024 * 1024;
test("Job data: the database alert opens at 250 MB, holds near the line and clears below 240 MB", async () => {
  const h = dataHarness();
  const at = async (minutes, bytes) => {
    await healthData(h, { ...GOOD_DATA, database_bytes: bytes }, BASE + minutes * MIN);
    if (minutes) h.fresh(minutes);
    return (await h.tick(minutes)).problems;
  };
  assert.deepEqual(await at(0, 250 * MB - 1), []);
  assert.deepEqual(await at(10, 245 * MB), [], "near the line without an open alert stays quiet");
  assert.deepEqual(await at(20, 250 * MB), ["**Job data**: database is 250 MB of the free 500 MB"]);
  await at(30, 262 * MB);
  await at(40, 263 * MB);
  await at(50, 245 * MB);
  await at(60, 251 * MB);
  assert.equal(h.messages.filter((m) => m.startsWith("🔴")).length, 1, "a changing size is one problem");
  assert.ok(!h.messages.some((m) => m.startsWith("✅")), "245 MB does not clear it");
  await at(70, 240 * MB - 1);
  await at(80, 239 * MB);
  assert.equal(h.messages.filter((m) => m.startsWith("✅") && m.includes("database is")).length, 1);
  assert.deepEqual(await at(90, 245 * MB), [], "after it clears, 245 MB does not reopen it");
});

test("Job data: an old pipeline without a database size is quiet, an unreadable one is unknown", async () => {
  const quietOne = dataHarness();
  await healthData(quietOne, GOOD_DATA);
  const result = await quietOne.tick();
  assert.deepEqual([result.problems, result.monitorOk], [[], true]);
  for (const bad of [null, "big", -1, 1.5]) {
    const h = dataHarness();
    assert.equal((await healthData(h, { ...GOOD_DATA, database_bytes: bad })).status, 204);
    const unknown = await h.tick();
    assert.deepEqual(unknown.problems, ["**Job data**: can't check the database size (the pipeline didn't report it)"]);
    assert.equal(unknown.monitorOk, false);
  }
});

test("Job data: a missing or unreadable size never clears an open database alert", async () => {
  const h = dataHarness();
  await healthData(h, { ...GOOD_DATA, database_bytes: 260 * MB });
  await h.tick(); await h.tick(10);
  for (const [minutes, extra] of [[20, { database_bytes: null }], [30, {}], [40, {}]]) {
    await healthData(h, { ...GOOD_DATA, ...extra }, BASE + minutes * MIN);
    h.fresh(minutes); await h.tick(minutes);
  }
  assert.ok(!h.messages.some((m) => m.startsWith("✅") && m.includes("database is")));
});

const SENDING = { sends_enabled: true, pause_reason: null, last_tick_at: BASE / 1000 - 60, failed: false };
async function sendingProblems(alerts) {
  const h = dataHarness();
  await healthData(h, alerts === undefined ? GOOD_DATA : { ...GOOD_DATA, alerts });
  return (await h.tick()).problems;
}

test("Job alerts: healthy, deliberately off and unknown states stay quiet", async () => {
  for (const alerts of [undefined, null, "bad", {}, SENDING, { ...SENDING, sends_enabled: false, last_tick_at: null }]) {
    assert.deepEqual(await sendingProblems(alerts), [], JSON.stringify(alerts));
  }
});

test("Job alerts: a stop, a silent sender and a failed run are reported", async () => {
  const stopped = (pause_reason) => sendingProblems({ ...SENDING, sends_enabled: false, pause_reason });
  assert.deepEqual(await stopped("bot_flagged"),
    ["**Job data**: job alerts stopped sending: Discord flagged the bot as spam. Don't turn sending back on until Discord clears it"]);
  assert.match((await stopped("token_invalid"))[0], /Discord rejected the bot token/);
  assert.match((await stopped("something_new"))[0], /the sender paused itself/);
  assert.match((await sendingProblems({ ...SENDING, last_tick_at: BASE / 1000 - 3600 }))[0], /hasn't run since <t:/);
  assert.match((await sendingProblems({ ...SENDING, last_tick_at: null }))[0], /has never run/);
  assert.match((await sendingProblems({ ...SENDING, failed: true }))[0], /failed partway through/);
  for (const [problem, text] of [["phone_key_invalid", /keys are wrong/], ["phone_rejected", /being refused/],
    ["channel_not_set_up", /no keys for/], ["tick_failed", /partway through/], ["new_one", /partway through/]]) {
    assert.match((await sendingProblems({ ...SENDING, failed: true, problem }))[0], text);
  }
});

test("Job alerts: the alert clears once sending is back on", async () => {
  const h = dataHarness();
  const at = async (minutes, alerts) => {
    await healthData(h, { ...GOOD_DATA, alerts }, BASE + minutes * MIN);
    if (minutes) h.fresh(minutes);
    await h.tick(minutes);
  };
  const off = { ...SENDING, sends_enabled: false, pause_reason: "bot_flagged" };
  await at(0, off); await at(10, off); await at(20, null);
  assert.equal(h.messages.filter((m) => m.startsWith("🔴") && m.includes("flagged the bot")).length, 1);
  assert.ok(!h.messages.some((m) => m.startsWith("✅")), "an unknown state clears nothing");
  // The old reason can stay in the database after a person turns sending on again.
  for (const minutes of [30, 40]) await at(minutes, { ...off, sends_enabled: true, last_tick_at: (BASE + minutes * MIN) / 1000 - 60 });
  assert.equal(h.messages.filter((m) => m.startsWith("✅") && m.includes("job alerts")).length, 1);
});
