import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TARGETS, failureStreak, isHourlyReminder, parseTargets, runScheduled } from "./worker.js";

const ONE = { TARGETS: "avyukthNarra/internship-watcher-discord:watch.yml" };

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("uses workflow-specific runs endpoint and detects a failure streak", async () => {
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (options?.method === "POST") return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [
      { conclusion: "failure", html_url: "https://github.com/run/2" },
      { conclusion: "cancelled", html_url: "https://github.com/run/1" },
      { conclusion: "success" },
    ] });
  };
  const result = await runScheduled(
    { scheduledTime: "2026-09-06T12:00:00.000Z" },
    { ...ONE, GH_PAT: "token", DISCORD_WEBHOOK_URL: "https://discord.test/hook" },
  );
  assert.equal(result.problems.length, 1);
  assert.match(requests[1].url, /actions\/workflows\/watch\.yml\/runs\?status=completed&branch=main/);
  assert.equal(requests[1].options.method, undefined);
  assert.equal(requests[2].options.method, "POST");
});

test("handles GitHub network errors and failed alert delivery", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.includes("dispatches")) throw new Error("offline");
    if (url.includes("/runs?")) return new Response("bad gateway", { status: 502 });
    return new Response("no", { status: 503 });
  };
  const result = await runScheduled(
    { scheduledTime: "2026-09-06T12:07:00.000Z" },
    { ...ONE, GH_PAT: "token", DISCORD_WEBHOOK_URL: "https://discord.test/hook" },
  );
  assert.equal(result.reminder, true);
  assert.equal(result.problems.length, 2);
  assert.equal(calls.length, 3);
});

test("detects a stale successful run", async () => {
  const messages = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") {
      messages.push(JSON.parse(options.body).content);
      return new Response(null, { status: 204 });
    }
    return Response.json({ workflow_runs: [{
      conclusion: "success",
      completed_at: "2026-09-06T10:00:00Z",
      html_url: "https://github.com/run/old",
    }] });
  };
  await runScheduled(
    { scheduledTime: Date.parse("2026-09-06T12:00:00.000Z") },
    { ...ONE, GH_PAT: "token", DISCORD_WEBHOOK_URL: "https://discord.test/hook" },
  );
  assert.match(messages.at(-1), /latest successful run is 120 minutes old/);
});

test("does not deliver non-hourly failure alerts", async () => {
  let alertCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (url.includes("discord.test")) alertCalls += 1;
    if (options?.method === "POST") throw new Error("offline");
    return new Response("bad gateway", { status: 502 });
  };
  const result = await runScheduled(
    { scheduledTime: "2026-09-06T12:10:00.000Z" },
    { ...ONE, GH_PAT: "token", DISCORD_WEBHOOK_URL: "https://discord.test/hook" },
  );
  assert.equal(result.reminder, false);
  assert.equal(result.problems.length, 2);
  assert.equal(alertCalls, 0);
});

test("hourly gating uses the scheduled event time and is stateless", () => {
  assert.equal(isHourlyReminder("2026-09-06T12:00:00Z"), true);
  assert.equal(isHourlyReminder("2026-09-06T12:09:00Z"), true);
  assert.equal(isHourlyReminder("2026-09-06T12:10:00Z"), false);
  assert.deepEqual(failureStreak([
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "success" },
  ]), 2);
});

test("defaults to all targets and dispatches only the frequent workflows on main", async () => {
  const dispatched = [];
  globalThis.fetch = async (url, options) => {
    if (url.includes("/dispatches")) {
      dispatched.push(url);
      assert.deepEqual(JSON.parse(options.body), { ref: "main" });
      return new Response(null, { status: 204 });
    }
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  const result = await runScheduled({ scheduledTime: "2026-09-06T12:10:00.000Z" }, { GH_PAT: "token" });
  assert.deepEqual(result.problems, []);
  assert.equal(DEFAULT_TARGETS.length, 3);
  assert.deepEqual(dispatched.sort(), [
    "https://api.github.com/repos/Internship-Watcher/internship-watcher/actions/workflows/pipeline.yml/dispatches",
    "https://api.github.com/repos/avyukthNarra/internship-watcher-discord/actions/workflows/watch.yml/dispatches",
  ]);
});

test("one failing target is reported by name and does not block the other", async () => {
  const messages = [];
  const dispatched = [];
  globalThis.fetch = async (url, options) => {
    if (url.includes("discord.test")) {
      messages.push(JSON.parse(options.body).content);
      return new Response(null, { status: 204 });
    }
    if (url.includes("/dispatches")) {
      dispatched.push(url);
      return new Response(null, { status: url.includes("internship-watcher-discord") ? 403 : 204 });
    }
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T11:58:00Z" }] });
  };
  const result = await runScheduled(
    { scheduledTime: "2026-09-06T12:00:00.000Z" },
    { GH_PAT: "token", DISCORD_WEBHOOK_URL: "https://discord.test/hook" },
  );
  assert.equal(dispatched.length, 2);
  assert.equal(result.problems.length, 1);
  assert.match(messages[0], /internship-watcher-discord\/watch\.yml\*\*: workflow dispatch failed \(HTTP 403\)/);
});

test("target parsing: TARGETS, legacy REPO fallback and invalid entries", () => {
  assert.deepEqual(parseTargets({ TARGETS: " a/b:one.yml , c/d:two.yaml " }).targets.map((t) => t.label),
    ["b/one.yml", "d/two.yaml"]);
  assert.deepEqual(parseTargets({ REPO: "owner/legacy" }).targets.map((t) => `${t.repo}:${t.workflow}`),
    ["owner/legacy:watch.yml"]);
  const parsed = parseTargets({ TARGETS: "a/b:ok.yml,bad,../x:y.yml,a/b:../evil.yml" });
  assert.equal(parsed.targets.length, 1);
  assert.equal(parsed.invalid.length, 3);
});

test("no valid targets is itself a problem", async () => {
  globalThis.fetch = async () => { throw new Error("should not be called"); };
  const result = await runScheduled({ scheduledTime: "2026-09-06T12:10:00.000Z" }, { TARGETS: "nope" });
  assert.equal(result.problems.length, 2);
});

test("alerts on the first pipeline freshness breach even between hourly reminders", async () => {
  const alerts = [];
  const env = { TARGETS: "Internship-Watcher/internship-watcher:pipeline.yml,avyukthNarra/internship-watcher-discord:watch.yml", DISCORD_WEBHOOK_URL: "https://discord.test/hook" };
  let updated = "2026-12-07T19:10:45Z";
  globalThis.fetch = async (url, options) => {
    if (url.includes("discord.test")) alerts.push(JSON.parse(options.body).content);
    if (options?.method === "POST") return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: url.includes("pipeline.yml")
      ? [{ conclusion: "success", updated_at: updated }]
      : [{ conclusion: "failure" }] });
  };
  const tick = (time) => runScheduled({ scheduledTime: Date.parse("2026-12-07T" + time + "Z") }, env);
  await tick("19:30:00");
  assert.equal(alerts.length, 0);
  await tick("19:40:00");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /pipeline.yml.*29 minutes old/);
  assert.doesNotMatch(alerts[0], /watch.yml/);
  await tick("19:50:00");
  assert.equal(alerts.length, 1);
  await tick("20:00:00");
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /watch.yml/);
  assert.match(alerts[1], /pipeline.yml/);
  updated = "2026-12-07T20:09:00Z";
  const recovered = await tick("20:10:00");
  assert.equal(recovered.problems.length, 1);
  assert.equal(alerts.length, 2);
});

test("pipeline first-alert window includes 25 minutes and excludes 35 minutes", async () => {
  const env = { TARGETS: DEFAULT_TARGETS[0], DISCORD_WEBHOOK_URL: "https://discord.test/hook" };
  const scheduledTime = Date.parse("2026-12-07T19:40:00Z");
  for (const [age, expected] of [[1499, 0], [1500, 1], [2099, 1], [2100, 0]]) {
    let alerts = 0;
    globalThis.fetch = async (url, options) => {
      if (url.includes("discord.test")) alerts++;
      if (options?.method === "POST") return new Response(null, { status: 204 });
      return Response.json({ workflow_runs: [{
        conclusion: "success", updated_at: new Date(scheduledTime - age * 1000).toISOString(),
      }] });
    };
    await runScheduled({ scheduledTime }, env);
    assert.equal(alerts, expected, "age in seconds: " + age);
  }
});


test("postings is monitored without dispatch and uses a 14-hour freshness limit with TARGETS override", async () => {
  const target = "Internship-Watcher/internship-watcher:postings.yml";
  let run = { conclusion: "success", completed_at: "2026-09-05T22:01:00Z" };
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(url);
    if (url.includes("discord.test")) return new Response(null, { status: 204 });
    assert.ok(!url.includes("/dispatches"));
    return Response.json({ workflow_runs: [run] });
  };
  const env = { TARGETS: target, DISCORD_WEBHOOK_URL: "https://discord.test/hook" };
  const tick = () => runScheduled({ scheduledTime: "2026-09-06T12:00:00Z" }, env);
  assert.deepEqual((await tick()).problems, []);
  run.completed_at = "2026-09-05T21:59:00Z";
  assert.match((await tick()).problems[0], /postings.yml.*841 minutes old/);
  run = { conclusion: "failure", html_url: "https://github.com/run/failed" };
  assert.match((await tick()).problems[0], /postings.yml.*failure/);
  assert.ok(calls.some((url) => url.includes("discord.test")));
});

test("heartbeat starts before checks and succeeds after a healthy tick", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes("healthcheck.test")) return new Response("OK");
    if (url.includes("dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  await runScheduled({ scheduledTime: "2026-09-06T12:10:00Z" }, { ...ONE, HEALTHCHECK_URL: "https://healthcheck.test/ping" });
  assert.deepEqual(calls.map((call) => call.url.includes("healthcheck.test") ? call.url : "github"), [
    "https://healthcheck.test/ping/start", "github", "github", "https://healthcheck.test/ping",
  ]);
});

test("heartbeat reports a failed required alert without leaking error details", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    if (url.includes("healthcheck.test")) { calls.push({ url, options }); return new Response("OK"); }
    if (url.includes("discord.test")) throw new Error("private webhook details");
    if (url.includes("dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [{ conclusion: "failure" }] });
  };
  await runScheduled({ scheduledTime: "2026-09-06T12:00:00Z" }, {
    ...ONE, HEALTHCHECK_URL: "https://healthcheck.test/ping", DISCORD_WEBHOOK_URL: "https://discord.test/hook",
  });
  assert.equal(calls.at(-1).url, "https://healthcheck.test/ping/fail");
  assert.match(calls.at(-1).options.body, /alert delivery/i);
  assert.doesNotMatch(calls.at(-1).options.body, /private/);
});

test("heartbeat reports dispatch or lookup failure even outside alert hours", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    if (url.includes("healthcheck.test")) { calls.push({ url, options }); return new Response("OK"); }
    if (url.includes("dispatches")) return new Response(null, { status: 503 });
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  await runScheduled({ scheduledTime: "2026-09-06T12:10:00Z" }, { ...ONE, HEALTHCHECK_URL: "https://healthcheck.test/ping" });
  assert.equal(calls.at(-1).url, "https://healthcheck.test/ping/fail");
  assert.match(calls.at(-1).options.body, /check|dispatch/i);
});

test("unset heartbeat makes no heartbeat requests", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.includes("dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  await runScheduled({ scheduledTime: "2026-09-06T12:10:00Z" }, ONE);
  assert.equal(calls.length, 2);
});

test("heartbeat request failures do not throw or prevent checks", async () => {
  let githubCalls = 0;
  globalThis.fetch = async (url) => {
    if (url.includes("healthcheck.test")) throw new Error("unavailable");
    githubCalls++;
    if (url.includes("dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  const result = await runScheduled({ scheduledTime: "2026-09-06T12:10:00Z" }, { ...ONE, HEALTHCHECK_URL: "https://healthcheck.test/ping" });
  assert.deepEqual(result.problems, []);
  assert.equal(githubCalls, 2);
});

test("a stalled heartbeat times out and the tick continues", async () => {
  let signal;
  let githubCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (url.includes("healthcheck.test")) {
      if (url.endsWith("/start")) { signal = options.signal; return new Promise(() => {}); }
      return new Response("OK");
    }
    githubCalls++;
    if (url.includes("dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [{ conclusion: "success", completed_at: "2026-09-06T12:05:00Z" }] });
  };
  await runScheduled({ scheduledTime: "2026-09-06T12:10:00Z" }, { ...ONE, HEALTHCHECK_URL: "https://healthcheck.test/ping" });
  assert.equal(githubCalls, 2);
  assert.equal(signal.aborted, true);
});
