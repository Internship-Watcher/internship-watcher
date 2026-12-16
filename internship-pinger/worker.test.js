import test from "node:test";
import assert from "node:assert/strict";
import worker, { IncidentMonitor, parseTargets, runScheduled } from "./worker.js";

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
  assert.match(h.messages[0], /failure.*runs\/2/);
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
  assert.match(h.messages.at(-1), /Reminder/);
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
  assert.ok(h.messages.filter((m) => m.includes("dispatch failed")).length >= 3);
  assert.match(h.messages.at(-1), /Resolved/);
  const count = h.messages.length;
  h.fresh(40); await h.tick(40);
  assert.equal(h.messages.length, count);
});

for (const status of ["queued", "in_progress", "waiting"]) {
  test(`${status} deadline is independent of a newer successful completion`, async () => {
    const h = harness();
    h.runs.push(run(2, { status, conclusion: null, created_at: new Date(BASE - 30 * MIN).toISOString(),
      run_started_at: new Date(BASE - 30 * MIN).toISOString() }));
    assert.ok((await h.tick()).problems.some((p) => p.includes(status)));
    await h.tick(10);
    assert.ok(h.messages.some((m) => m.includes(status)));
  });
}

for (const [workflow, limit] of [["pipeline.yml", 25], ["watch.yml", 30], ["postings.yml", 840]]) {
  test(`${workflow} freshness threshold includes exactly ${limit} minutes`, async () => {
    const target = `Internship-Watcher/internship-watcher:${workflow}`;
    const h = harness({ TARGETS: target, TARGET_CONFIG: "{}", SOURCE_HEALTH_ENABLED: "false" });
    h.runs = [run(1, { created_at: new Date(BASE - limit * MIN + 1).toISOString(),
      updated_at: new Date(BASE - limit * MIN + 1).toISOString() })];
    assert.ok(!(await h.tick()).problems.some((p) => p.includes("successful completion")));
    h.runs[0].updated_at = new Date(BASE - limit * MIN).toISOString();
    const result = await h.tick(0.001);
    assert.ok(result.problems.some((p) => p.includes("successful completion")));
  });
}

test("disabled workflow and missing schedule are not masked by dispatch success", async () => {
  const h = harness(); h.workflowState = "disabled_inactivity";
  h.runs = [run(1, { event: "workflow_dispatch" })];
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("disabled_inactivity")));
  assert.ok(h.messages.some((m) => m.includes("schedule")));
});

test("event-driven workflows are monitor-only and never invent missing schedules", async () => {
  const h = harness({ TARGETS: "a/b:website.yml,a/b:source-doctor.yml,a/b:test.yml", TARGET_CONFIG: "{}" });
  h.runs = [];
  assert.deepEqual((await h.tick()).problems, []);
  assert.ok(!h.requests.some((u) => u.includes("dispatches")));
  h.runs = [run(5, { conclusion: "cancelled", event: "push" })];
  await h.tick(10); await h.tick(20);
  assert.ok(h.messages.some((m) => m.includes("cancelled")));
});

test("unknown timestamps and malformed payloads are not healthy", async () => {
  const h = harness(); h.runs = [run(1, { updated_at: "nonsense" })];
  assert.ok((await h.tick()).problems.some((p) => p.includes("timestamp")));
  await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("timestamp")));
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
  assert.ok(h.messages.some((m) => m.includes("board") && m.includes("source down")));
  assert.ok(h.messages.some((m) => m.includes("laptop")));
});

test("missing or stale pipeline health is explicit; unavailable health never clears source outage", async () => {
  const h = harness({ SOURCE_HEALTH_ENABLED: "true", PIPELINE_HEALTH_TOKEN: "test-health-token" });
  await h.tick(); await h.tick(10);
  assert.ok(h.messages.some((m) => m.includes("health summary")));
  await health(h, { board: { ok: false, failing_since: (BASE - 6 * 60 * MIN) / 1000 } }, BASE + 20 * MIN);
  h.fresh(20); await h.tick(20); h.fresh(30); await h.tick(30);
  h.fresh(60); await h.tick(60); h.fresh(70); await h.tick(70);
  assert.ok(!h.messages.some((m) => m.includes("Resolved") && m.includes("board")));
});

test("timed-out webhook retries the same durable event ID without exposing exception text", async () => {
  const h = harness(); h.dispatchStatus = 500; h.discordStatus = "timeout";
  await h.tick(); await h.tick(10);
  const first = h.messages[0];
  h.discordStatus = 204;
  await h.tick(20);
  assert.equal(h.messages[1], first);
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
  assert.match(h.messages.at(-1), /^Alert/);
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
  h.fresh(49); assert.ok(!(await h.tick(49)).problems.some((p) => p.includes("health summary")));
  h.fresh(50); assert.ok((await h.tick(50)).problems.some((p) => p.includes("health summary")));
});

test("a run rerun with a new attempt gets its own confirmed failure alert", async () => {
  const h = harness({ TARGETS: "a/b:test.yml", TARGET_CONFIG: "{}" });
  h.runs = [run(2, { conclusion: "failure" })];
  await h.tick(); await h.tick(10);
  h.runs = [run(2, { conclusion: "failure", run_attempt: 2 })];
  await h.tick(20); await h.tick(30);
  assert.equal(h.messages.filter((m) => m.startsWith("Alert")).length, 2);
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
  assert.ok(h.messages.some((m) => /failure/.test(m)));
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
  assert.ok(h.messages.some(m => m.includes("GitHub schedule")));
  assert.ok(h.messages.some(m => m.includes("dispatch failed")));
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
  assert.equal(h.messages.at(-1), "Resolved: **b/watch.yml** recovered — https://github.com/a/b/actions/runs/2");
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
    assert.equal(problems.filter(p => p.includes("queued for")).length, 2);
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
  assert.ok(problems.some((p) => /in_progress for 45 minutes/.test(p)));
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
