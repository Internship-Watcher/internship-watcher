import { emptyState, reconcile, retire, deliverPending, MAX_DELIVERIES, MINUTE } from "./monitor.js";
import { heartbeat } from "./heartbeat.js";
import { ALERT_NAMES, JOB_SOURCE_NAMES, discordTime, displayName, formatDuration, githubTrouble,
  quietSourceName, runOutcome } from "./alert-text.js";

const DEFAULT_REPO = "Internship-Watcher/internship-watcher";
const WORKFLOW = "watch.yml";
const DEFAULT_TARGETS = [
  `${DEFAULT_REPO}:pipeline.yml`, `${DEFAULT_REPO}:postings.yml`,
  "avyukthNarra/internship-watcher-discord:watch.yml",
  `${DEFAULT_REPO}:website.yml`, `${DEFAULT_REPO}:test.yml`,
];
const TARGET_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_-][A-Za-z0-9_.-]*:[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml$/;
const HOUR = 60 * MINUTE;
// GitHub reports these Dec 7 first attempts as queued but cannot cancel them.
// Remove when GitHub clears them. Other old jobs and new attempts must still alert.
const GHOST_QUEUES = new Set([
  `${DEFAULT_REPO}:pipeline.yml:47900841441`,
  `${DEFAULT_REPO}:pipeline.yml:47900093443`,
  "avyukthNarra/internship-watcher-discord:watch.yml:47900093450",
]);
const isGhostQueue = (prefix, run) =>
  run.status === "queued" && (run.run_attempt ?? 1) === 1 && GHOST_QUEUES.has(`${prefix}:${run.id}`);
const HISTORY_MS = 24 * HOUR;
const MAX_PAGES = 5;
const REQUEST_LIMIT = 50;
const NEW_ALERT_SLOTS = 2;
const COVERAGE_CONFIRM_TICKS = 3;
const INCOMPLETE_BUDGET = "request limit reached; coverage incomplete";
const IN_FLIGHT = ["queued", "in_progress", "waiting", "pending", "requested"];
const FAILED = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
// Job-data sanity thresholds (numbers come from the pipeline's health summary).
const DATA_LIMITS = Object.freeze({
  // Half of the free plan's 500 MB. An open alert closes only below the lower size,
  // so a database sitting near the line doesn't open and close it repeatedly.
  databaseOpenBytes: 250 * 1024 * 1024,
  databaseCloseBytes: 240 * 1024 * 1024,
  // The sender runs after each pipeline run, so this is about six missed runs.
  alertSenderMaxAgeMs: HOUR,
  // Alert when open jobs fall below this share of the day's highest count. Seasonal
  // decline is gradual and never halves in a day; a broken closure sweep or upsert does.
  openJobsDropFraction: 0.5,
  sourceOpenJobsMinimum: 50,
  // Wording only: the window of open_jobs_24h_max. Must match OPEN_JOBS_BASELINE_SECONDS
  // in source_health.py, which computes that maximum.
  openJobsWindowMs: 24 * HOUR,
  // Hundreds of boards plus three feeds add new postings every day in season, so a
  // whole day with nothing new means discovery or the upsert is broken.
  newJobsWithinMs: 24 * HOUR,
  // The site turns pay/sponsorship filters off once the snapshot is 48 h old
  // (SNAPSHOT_TTL in site/src/lib/posting-index.ts). Postings refresh every 12 h,
  // so 36 h means two refreshes have been missed and leaves 12 h to fix it.
  postingsSnapshotMaxAgeMs: 36 * HOUR,
});

function parseTargets(env) {
  const raw = env.TARGETS ? env.TARGETS.split(",") : env.REPO ? [`${env.REPO}:${WORKFLOW}`] : DEFAULT_TARGETS;
  const targets = [], invalid = [];
  let config = {};
  try {
    config = JSON.parse(env.TARGET_CONFIG || "{}");
    if (!config || Array.isArray(config) || typeof config !== "object") throw new Error();
  } catch { invalid.push("TARGET_CONFIG isn't a JSON object"); config = {}; }
  for (const entry of new Set(raw.map((v) => v.trim()).filter(Boolean))) {
    if (!TARGET_PATTERN.test(entry)) { invalid.push("TARGETS has an entry that isn't owner/repo:workflow.yml"); continue; }
    const [repo, workflow] = entry.split(":");
    const frequent = workflow === "pipeline.yml" || workflow === "watch.yml";
    const scheduled = frequent || workflow === "postings.yml";
    const options = { scheduled, dispatch: scheduled, branch: "main",
      staleMinutes: workflow === "pipeline.yml" ? 25 : workflow === "postings.yml" ? 840 : 30,
      scheduleMinutes: workflow === "postings.yml" ? 840 : 30,
      queueMinutes: 20, runningMinutes: 30, ...config[entry] };
    const keys = new Set(["scheduled", "dispatch", "branch", "staleMinutes", "scheduleMinutes", "queueMinutes", "runningMinutes"]);
    if (Object.keys(options).some((k) => !keys.has(k)) ||
        typeof options.scheduled !== "boolean" || typeof options.dispatch !== "boolean" ||
        typeof options.branch !== "string" || !/^[\w./-]+$/.test(options.branch) ||
        ["staleMinutes", "scheduleMinutes", "queueMinutes", "runningMinutes"].some((k) =>
          !Number.isFinite(options[k]) || options[k] <= 0)) {
      invalid.push(`TARGET_CONFIG settings for ${entry} are invalid`); continue;
    }
    const label = `${repo.split("/")[1]}/${workflow}`;
    targets.push({ repo, workflow, key: entry, label, name: displayName(repo, workflow) ?? label,
      ...options, staleMs: options.staleMinutes * MINUTE });
  }
  return { targets, invalid };
}

// `unknown: true` marks an observation the monitor could not verify: the tick's checks
// are then not OK. `link` is shown after the reason in Discord.
function observation(key, scope, name, reason, extra = {}) {
  const { link, ...rest } = extra;
  return { key, scope, name, reason, ...(link ? { link } : {}),
    message: `**${name}**: ${reason}${link ? ` — ${link}` : ""}`, ...rest };
}

function githubHeaders(env) {
  return { ...(env.GH_PAT ? { Authorization: `Bearer ${env.GH_PAT}` } : {}),
    Accept: "application/vnd.github+json", "User-Agent": "internship-watcher-pinger" };
}

async function github(url, headers, options = {}) {
  let response;
  try { response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000), redirect: "manual", ...options }); }
  catch { throw new Error("GitHub network error or timeout"); }
  if (!response.ok) throw new Error(`GitHub API failed (HTTP ${response.status})`);
  if (options.method === "POST") return null;
  try { return await response.json(); } catch { throw new Error("GitHub returned invalid JSON"); }
}

function timestamp(value, now) {
  const n = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(n) && n <= now + 5 * MINUTE ? n : null;
}

async function getRuns(base, target, read, now, filter, paginate, primary) {
  const result = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = new URLSearchParams({ branch: target.branch, per_page: paginate ? "100" : "1", ...filter, page: String(page) });
    let payload;
    try { payload = await read(`${base}/runs?${query}`, primary && page === 1); }
    catch (e) { return { runs: result, incomplete: e.message, partial: page > 1 || !primary || e.message === INCOMPLETE_BUDGET }; }
    if (!Array.isArray(payload?.workflow_runs) || payload.workflow_runs.some((r) =>
      !r || !Number.isSafeInteger(r.id) || typeof r.status !== "string" ||
      (r.status === "completed" && typeof r.conclusion !== "string"))) {
      return { runs: result, incomplete: "malformed workflow run data", partial: page > 1 || !primary };
    }
    result.push(...payload.workflow_runs);
    if (!paginate || payload.workflow_runs.length < 100) return { runs: result };
    // Use status filters for older in-flight runs once the recent history ends.
    if (!filter.status && payload.workflow_runs.every((r) => {
      const at = timestamp(r.created_at, now); return at !== null && now - at > HISTORY_MS;
    })) return { runs: result, olderRuns: true };
  }
  return { runs: result, incomplete: "workflow run pagination limit reached; history is incomplete", partial: true };
}

function tickBudget(env, targets, state, now) {
  // The scheduled entry point makes one Durable Object call and up to two heartbeat
  // requests. Count the stored health read too, and leave room for pending Discord
  // messages and a few new ones. Delivery can use any slots left after checks.
  let remaining = REQUEST_LIMIT - 1 - (env.HEALTHCHECK_URL ? 2 : 0);
  const pending = env.DISCORD_WEBHOOK_URL
    ? Object.values(state.incidents).reduce((count, incident) => count + incident.outbox.length, 0) : 0;
  const deliveries = env.DISCORD_WEBHOOK_URL ? Math.min(MAX_DELIVERIES, pending + NEW_ALERT_SLOTS) : 0;
  const dispatches = new Set(targets.filter((target) => {
    const last = state.dispatches?.[target.key];
    const interval = target.workflow === "postings.yml" ? 12 * HOUR : 0;
    return target.dispatch && (last == null || now - last >= interval);
  }).map(({ key }) => key));
  function take(reserved = 0) {
    if (remaining <= reserved) throw new Error(INCOMPLETE_BUDGET);
    remaining--;
  }
  // Each target has a workflow lookup and first pages for history, success and queue.
  // Keep those slots available ahead of continuation pages and exact-attempt reads.
  let primaryReads = targets.reduce((count, target) => count + (target.scheduled ? 5 : 4), 0);
  const headers = githubHeaders(env);
  return {
    get remaining() { return remaining; },
    get extraReads() { return Math.max(0, remaining - deliveries - dispatches.size - primaryReads); },
    health: () => take(deliveries + dispatches.size),
    read: (url, primary = false) => {
      if (primary) primaryReads--;
      take(deliveries + dispatches.size + (primary ? 0 : primaryReads));
      return github(url, headers);
    },
    async dispatch(key, base, branch) {
      if (!dispatches.delete(key)) return false;
      take(deliveries);
      await github(`${base}/dispatches`, { ...headers, "Content-Type": "application/json" }, {
        method: "POST", body: JSON.stringify({ ref: branch }),
      });
      return true;
    },
    send: (url, options) => {
      take();
      return fetch(url, options);
    },
  };
}

async function readTarget(target, budget, now, state) {
  const observations = [], checked = new Set();
  let monitorOk = true;
  const prefix = target.key;
  const add = (kind, reason, scope = `${prefix}/runs`, extra = {}) =>
    observations.push(observation(`${prefix}/${kind}`, scope, target.name, reason, extra));
  const base = `https://api.github.com/repos/${target.repo}/actions/workflows/${target.workflow}`;
  for (const name of ["workflow-api", "runs-api", "dispatch"]) checked.add(`${prefix}/${name}`);
  try {
    if (await budget.dispatch(prefix, base, target.branch)) {
      state.dispatches ||= {};
      state.dispatches[prefix] = now;
    }
  } catch (e) { monitorOk = false; add("dispatch", `couldn't start the run (${githubTrouble(e.message)})`, `${prefix}/dispatch`); }
  let enabled = false;
  try {
    const workflow = await budget.read(base, true);
    if (typeof workflow?.state !== "string") throw new Error("unknown workflow state");
    checked.add(`${prefix}/workflow`);
    enabled = workflow.state === "active";
    if (!enabled) add("disabled", `workflow is turned off in GitHub (${workflow.state})`, `${prefix}/workflow`);
  } catch (e) { monitorOk = false; add("workflow-api", `couldn't check the workflow (${githubTrouble(e.message)})`, `${prefix}/workflow-api`); }
  const healthyDispatch = target.dispatch && enabled && monitorOk;
  let runError, coverageGap;
  const readRuns = async (filter, paginate = false, primary = true) => {
    const group = await getRuns(base, target, budget.read, now, filter, paginate, primary);
    if (group.incomplete) {
      const reason = `couldn't read all workflow runs (${githubTrouble(group.incomplete)})`;
      if (group.partial) coverageGap ??= reason;
      else runError ??= reason;
    }
    return group;
  };
  const [history, successes, schedules, queued] = await Promise.all([
    readRuns({}, true),
    readRuns({ status: "success" }),
    target.scheduled ? readRuns({ event: "schedule" }) : { runs: [] },
    readRuns({ status: "queued" }, true),
  ]);
  return { target, observations, checked, add, monitorOk, healthyDispatch, enabled, readRuns, history, successes, schedules,
    queued, older: [], runError, get coverageGap() { return coverageGap; } };
}

async function readOlderRuns(scans, budget, now, state) {
  const lastChecked = state.olderRunChecks ?? {};
  const work = scans.filter(({ history }) => history.olderRuns).flatMap((scan) =>
    IN_FLIGHT.slice(1).map((status) => ({ scan, status, key: `${scan.target.key}/${status}` })));
  // Give the stalest status lists the first slots. A deferred list has no read result.
  work.sort((a, b) => (lastChecked[a.key] ?? -1) - (lastChecked[b.key] ?? -1));
  // Leave room for exact attempts as well as searches for new incidents.
  const rechecks = Object.entries(state.incidents).filter(([key, incident]) => incident.closedAt == null &&
    !incident.attemptCompleted && (key.includes("/stuck/") ||
      (key.includes("/failed/") && incident.confirmed && incident.historicalAt == null && !incident.attemptRecovered)));
  const reserve = Math.min(4, rechecks.length);
  const limit = Math.max(0, budget.extraReads - reserve);
  state.olderRunChecks = {};
  for (const { key } of work) {
    if (lastChecked[key] != null) state.olderRunChecks[key] = lastChecked[key];
  }
  await Promise.all(work.slice(0, limit).map(async ({ scan, status, key }) => {
    const group = await scan.readRuns({ status }, true, false);
    if (!group.incomplete) state.olderRunChecks[key] = now;
    scan.older.push(group);
  }));
}

async function checkTarget(scan, budget, now, state) {
  const { target, observations, checked, add, healthyDispatch, enabled, history, successes,
    schedules, queued, older, runError } = scan;
  let { monitorOk, coverageGap } = scan;
  let coverageKey;
  const prefix = target.key;
  const noTime = "GitHub sent no valid time";
  const completion = (run) => timestamp(run.completed_at, now) ?? timestamp(run.updated_at, now);
  try {
    const recent = history.runs;
    const runs = new Map();
    for (const run of [...recent, ...queued.runs, ...older.flatMap((group) => group.runs)]) {
      const key = `${run.id}:${run.run_attempt || 1}`;
      if (runs.get(key)?.status !== "completed") runs.set(key, run);
    }
    const successfulRuns = [...successes.runs, ...recent.filter((r) => r.status === "completed" && r.conclusion === "success")];
    const successTimes = successfulRuns.map(completion).filter((at) => at !== null);
    const successAt = successTimes.length ? Math.max(...successTimes) : null;
    // For legacy failures with no finish time, the observation itself proves the
    // attempt had already failed by firstSeen.
    const laterSuccess = (at) => successAt !== null && at != null && successAt > at;
    const recoveredAttempts = new Set();
    const incidents = Object.entries(state.incidents).filter(([key, incident]) =>
      incident.closedAt == null && key.startsWith(`${prefix}/`));
    incidents.sort(([, a], [, b]) => (a.lastAttemptCheck ?? -1) - (b.lastAttemptCheck ?? -1));
    let rechecks = 0;
    let unresolvedStuck = false;
    for (const [key, incident] of incidents) {
      const match = /^(stuck|failed)\/(\d+):(\d+)$/.exec(key.slice(prefix.length + 1));
      if (!match) continue;
      const [, kind, id, attempt] = match;
      const runKey = `${id}:${attempt}`;
      const listed = runs.get(runKey);
      if (kind === "stuck") {
        incident.scope = key;
        if (listed?.status === "completed") incident.attemptCompleted = true;
        if (incident.attemptCompleted) {
          checked.add(key);
          continue;
        }
        if (listed) continue;
      }
      if (kind === "failed" && (!incident.confirmed || incident.attemptRecovered || incident.historicalAt != null ||
          (listed && completion(listed) !== null) || laterSuccess(incident.firstSeen))) continue;
      if (rechecks >= 10 || !budget.extraReads) {
        unresolvedStuck ||= kind === "stuck" && incident.confirmed;
        continue;
      }
      rechecks++;
      incident.lastAttemptCheck = now;
      try {
        const run = await budget.read(`https://api.github.com/repos/${target.repo}/actions/runs/${id}/attempts/${attempt}`);
        if (String(run?.id) !== id || String(run.run_attempt || 1) !== attempt ||
            !(IN_FLIGHT.includes(run.status) || (run.status === "completed" && typeof run.conclusion === "string"))) {
          throw new Error("malformed workflow run data");
        }
        runs.set(runKey, run);
        if (kind === "stuck" && run.status === "completed") {
          // Completion of this exact attempt is permanent, even when the next scan skips it.
          incident.attemptCompleted = true;
          checked.add(key);
        }
        if (kind === "failed" && run.status === "completed" && ["success", "neutral", "skipped"].includes(run.conclusion)) {
          recoveredAttempts.add(key);
        }
      } catch (e) {
        coverageGap ??= `couldn't recheck a run attempt (${githubTrouble(e.message)})`;
      }
    }
    const runsComplete = !runError && !coverageGap;
    if (runsComplete) checked.add(`${prefix}/runs`);
    else {
      const scope = `${prefix}/runs-api`;
      if (runError) {
        monitorOk = false;
        add("runs-api", runError, scope);
      } else {
        coverageKey = scope;
        add("runs-api", coverageGap, scope, { confirmAfterTicks: COVERAGE_CONFIRM_TICKS });
      }
    }
    const latest = recent[0];
    const lastRunAt = latest ? timestamp(latest.created_at, now) : null;
    // A normal queue or running interval is not a failure. Preserve the last
    // completed outcome until an in-flight run exceeds its own deadline. Every
    // in-flight run counts, so a newer queued or completed run cannot hide an
    // older stuck one that the alert loop below reports.
    const pending = IN_FLIGHT.includes(latest?.status);
    // Runs are listed by creation. In one concurrency group a newer run can
    // finish (for example, cancelled while pending) before an older one does,
    // so the last outcome is the run that completed last.
    const completedAt = (r) => completion(r) ?? -Infinity;
    const completedRun = recent.filter((r) => r.status === "completed")
      .reduce((last, r) => (!last || completedAt(r) > completedAt(last) ? r : last), undefined);
    let overdue = unresolvedStuck, unknownStart = false;
    for (const run of runs.values()) {
      if (!IN_FLIGHT.includes(run.status) || isGhostQueue(prefix, run)) continue;
      const running = run.status === "in_progress";
      const since = timestamp(running ? run.run_started_at : run.created_at, now);
      if (since === null) unknownStart = true;
      else if (now - since >= (running ? target.runningMinutes : target.queueMinutes) * MINUTE) overdue = true;
    }
    let runState = "unknown";
    if (lastRunAt !== null && (pending || latest?.status === "completed")) {
      if (FAILED.has(completedRun?.conclusion) && !(successAt !== null && successAt > completedAt(completedRun))) runState = "outage";
      else if (completedRun?.conclusion === "success" || successAt !== null) runState = "operational";
      if (runState !== "outage") {
        if (unknownStart) runState = "unknown";
        else if (overdue) runState = "degraded";
      }
    }
    state.targetStatus ||= {};
    state.targetStatus[prefix] = { lastRunAt, successAt, pending, overdue, runState: !monitorOk || !runsComplete ? "unknown" : !enabled ? "outage" : runState, checkedAt: now };

    const freshnessScope = `${prefix}/freshness`;
    if (target.scheduled) {
      const fresh = successAt !== null && now - successAt < target.staleMs;
      // A fresh completion proves freshness even with missing pages. To declare a
      // workflow stale, require the latest-success lookup or a complete history read.
      if (fresh) checked.add(freshnessScope);
      else if (successfulRuns.length && successAt === null) {
        add("success-timestamp", `can't tell when the last successful run finished (${noTime})`, freshnessScope, { unknown: true });
      } else if (!successes.incomplete || (!history.incomplete && !history.olderRuns)) {
        checked.add(freshnessScope);
        add("freshness", successAt === null ? "no successful run found"
          : `no successful run in ${formatDuration(now - successAt)}`, freshnessScope);
      }
      const scheduleAt = schedules.runs[0] ? timestamp(schedules.runs[0].created_at, now) : null;
      // The native cron is only a fallback for a healthy dispatched workflow.
      // Without dispatch, the native schedule is the primary trigger.
      const fallback = healthyDispatch && fresh;
      if (schedules.runs.length && scheduleAt === null) add("schedule-timestamp", `can't tell when it last ran on schedule (${noTime})`, undefined, { unknown: true });
      else if (!schedules.incomplete && (!schedules.runs.length || now - scheduleAt >= target.scheduleMinutes * MINUTE)) {
        const message = !schedules.runs.length ? "hasn't run on schedule (GitHub has none on record)"
          : `hasn't run on schedule since ${discordTime(scheduleAt)}`;
        if (fallback) console.warn(`[fallback schedule] ${target.label}: ${message}`);
        else add("schedule", message);
      }
    } else checked.add(freshnessScope);
    for (const run of runs.values()) {
      if (isGhostQueue(prefix, run)) continue;
      const id = `${run.id}:${run.run_attempt || 1}`;
      // Construct links rather than echo arbitrary response URLs into Discord.
      const link = `https://github.com/${target.repo}/actions/runs/${run.id}`;
      const created = timestamp(run.created_at, now);
      const previousFailure = state.incidents[`${prefix}/failed/${id}`];
      const completed = completion(run) ?? previousFailure?.historicalAt ?? null;
      if (created === null || (run.status === "completed" && completed === null)) {
        add(`timestamp/${id}`, `can't tell when a run happened (${noTime})`, undefined, { link, unknown: true });
      }
      if (run.status === "completed") {
        if (FAILED.has(run.conclusion) && (previousFailure || completed === null || now - completed <= HISTORY_MS)) {
          add(`failed/${id}`, runOutcome(run.conclusion), `${prefix}/runs`, {
            link, historical: true, historicalAt: completed, resolved: laterSuccess(completed ?? previousFailure?.firstSeen),
          });
        } else if (!["success", "neutral", "skipped", ...FAILED].includes(run.conclusion)) {
          add(`conclusion/${id}`, runOutcome(run.conclusion), undefined, { link, unknown: true });
        }
      } else if (IN_FLIGHT.includes(run.status)) {
        const started = run.status === "in_progress" ? timestamp(run.run_started_at, now) : created;
        const limit = (run.status === "in_progress" ? target.runningMinutes : target.queueMinutes) * MINUTE;
        const doing = { queued: "waiting to start", in_progress: "running", waiting: "waiting for approval" }[run.status] ?? run.status;
        if (started === null) add(`timestamp/${id}`, `can't tell when a ${doing} run started (${noTime})`, undefined, { link, unknown: true });
        else if (now - started >= limit) add(`stuck/${id}`, `run has been ${doing} for ${formatDuration(now - started)}`,
          `${prefix}/stuck/${id}`, { link });
      } else add(`status/${id}`, "run is in an unrecognised state", undefined, { link, unknown: true });
    }
    // A failure can outlive the initial history window. Use positive recovery
    // evidence so its pending delivery and reminders survive a partial read.
    for (const [key, incident] of Object.entries(state.incidents)) {
      if (!key.startsWith(`${prefix}/failed/`) || incident.closedAt != null || observations.some((p) => p.key === key)) continue;
      observations.push({ key, scope: `${prefix}/runs`, message: incident.message, historical: true,
        name: incident.name, reason: incident.reason, link: incident.link,
        historicalAt: incident.historicalAt, attemptRecovered: recoveredAttempts.has(key),
        resolved: incident.attemptRecovered || recoveredAttempts.has(key) || laterSuccess(incident.historicalAt ?? incident.firstSeen) });
    }
  } catch (e) { monitorOk = false; add("runs-api", `couldn't read recent runs (${githubTrouble(e.message)})`, `${prefix}/runs-api`);
    state.targetStatus ||= {}; state.targetStatus[prefix] = { runState: "unknown", checkedAt: now }; }
  if (observations.some((p) => p.unknown)) monitorOk = false;
  return { observations, checked, monitorOk, coverageKey };
}

function isWorkdayHost(source) {
  try { return new URL(source).hostname.endsWith(".myworkdayjobs.com"); } catch { return false; }
}

function healthTime(v, now) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v * 1000 <= now + 5 * MINUTE ? v * 1000 : null;
}

function quietSource(source, record, now, checked) {
  if (!record.ok || record.skipped) return;
  const observed = healthTime(record.raw_scan_at, now);
  const since = record.empty_since === 0 ? 0 : healthTime(record.empty_since, now);
  const list = record.empty_grace_hours === 5;
  if (observed === null || since === null || since > observed ||
      (record.empty_grace_hours !== undefined && !list)) return;
  const key = `quiet-source/${source}`;
  // Only postings clear an incident. A new, short empty streak is neither quiet nor recovered.
  if (since === 0) checked.add(key);
  if (since === 0 || observed - since < (list ? 5 : 72) * HOUR) return;
  const name = quietSourceName(source, list);
  return observation(key, key, ALERT_NAMES.sources, `${name} has returned no postings since ${discordTime(since)}`,
    { checkedIntermittently: true, ...(list ? {} : { quietBoard: name }) });
}

function checkHealth(health, env, now, state) {
  const observations = [], checked = new Set(["health-summary"]);
  const add = (key, reason, scope = "health-summary", extra) =>
    observations.push(observation(key, scope, ALERT_NAMES.sources, reason, extra));
  const at = health?.last_completed_scan * 1000;
  if (!Number.isFinite(at) || now - at >= 30 * MINUTE || at > now + 5 * MINUTE) {
    add("health-summary", "the pipeline hasn't reported source health in 30+ min");
    return { observations, checked, monitorOk: false };
  }
  const laptopDown = health.sources["workday:laptop-results"]?.ok === false;
  for (const [source, record] of Object.entries(health.sources)) {
    const scope = `source/${source}`;
    if (!(laptopDown && isWorkdayHost(source))) {
      const quiet = quietSource(source, record, now, checked);
      if (quiet) observations.push(quiet);
    }
    if (record.ok) { checked.add(scope); continue; }
    const laptop = source === "workday:laptop-results";
    const since = (laptop ? record.laptop_unavailable_since : record.failing_since ?? record.unavailable_since) * 1000;
    // Avoid one duplicate incident per Workday board for the same laptop outage.
    if (laptopDown && !laptop && isWorkdayHost(source)) continue;
    // Throttling is not failure, but laptop unavailability always is. Per-board
    // laptop skips are tracked too (pipeline preserves a failure start for them).
    if (record.skipped && !laptop && record.failing_since == null && record.unavailable_since == null) continue;
    checked.add(scope);
    if (!Number.isFinite(since) || since > now + 5 * MINUTE) {
      add(`source/${source}`, `${source} is down (start time unknown)`, scope, { unknown: true });
    } else if (now - since >= (laptop ? 0 : 5 * HOUR)) {
      add(`source/${source}`, laptop ? "laptop Workday results are stale or missing" : `${source} has been down since ${discordTime(since)}`, scope);
    }
  }
  checkData(health.data, now, observations, checked, state, laptopDown);
  return { observations, checked, monitorOk: !observations.some((p) => p.unknown) };
}

// Runs that succeed but leave the job data wrong. A missing or invalid number (older
// pipeline, failed read) is unknown: it raises a "can't check" incident and leaves its
// scope unchecked, so it never alerts as data-wrong nor clears an open data incident.
const SENDING_STOPPED = {
  bot_flagged: "Discord flagged the bot as spam. Don't turn sending back on until Discord clears it",
  token_invalid: "Discord rejected the bot token",
};

const SENDING_PROBLEM = {
  phone_key_invalid: "the phone alert keys are wrong or incomplete, so no phone alerts are going out",
  phone_rejected: "every phone alert is being refused. Check that the site and the sender use the same phone alert keys",
  channel_not_set_up: "someone turned on a kind of alert that the sender has no keys for",
};

/** Job alerts report through the pipeline, so watching them costs no extra request. */
function checkAlertSending(alerts, now, add, checked) {
  // Unknown before the alert tables exist, and from older pipelines.
  if (!alerts || typeof alerts !== "object" || typeof alerts.sends_enabled !== "boolean") return;
  const scope = "data/alert-sending";
  checked.add(scope);
  if (!alerts.sends_enabled) {
    // Off without a reason is a person's choice.
    if (alerts.pause_reason) add("alert-sending", `job alerts stopped sending: ${SENDING_STOPPED[alerts.pause_reason] ?? "the sender paused itself"}`, scope);
    return;
  }
  const last = healthTime(alerts.last_tick_at, now);
  if (last === null) add("alert-sending", "job alerts are on, but the sender has never run", scope);
  else if (now - last >= DATA_LIMITS.alertSenderMaxAgeMs) add("alert-sending", `job alerts are on, but the sender hasn't run since ${discordTime(last)}`, scope);
  else if (alerts.failed === true) add("alert-sending", SENDING_PROBLEM[alerts.problem] ?? "the last job alert run failed partway through", scope);
}

function checkData(data, now, observations, checked, state, laptopDown) {
  const add = (key, reason, scope, extra) =>
    observations.push(observation(`data/${key}`, scope, ALERT_NAMES.data, reason, extra));
  const missing = "(the pipeline didn't report it)";
  const hours = (ms) => `${ms / HOUR} h`; // thresholds read as "24 h", not "1 d"
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    add("missing", `can't check job data ${missing}`, "data", { unknown: true });
    return;
  }
  checked.add("data");
  const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
  const n = (v) => v.toLocaleString("en-US");
  const size = count(data.database_bytes);
  // Pipelines from before this number don't send it: leave the scope unchecked, without an alert.
  if (size === null) {
    if (Object.hasOwn(data, "database_bytes")) {
      add("database-size-unknown", `can't check the database size ${missing}`, "data/database-size", { unknown: true });
    }
  } else {
    checked.add("data/database-size");
    const incident = state.incidents["data/database-size"];
    const threshold = incident && incident.closedAt == null ? DATA_LIMITS.databaseCloseBytes : DATA_LIMITS.databaseOpenBytes;
    if (size >= threshold) add("database-size", `database is ${Math.round(size / (1024 * 1024))} MB of the free 500 MB`, "data/database-size");
  }
  checkAlertSending(data.alerts, now, add, checked);
  const open = count(data.open_jobs), max = count(data.open_jobs_24h_max);
  if (open === null) add("open-jobs-unknown", `can't check open jobs ${missing}`, "data/open-jobs", { unknown: true });
  else {
    checked.add("data/open-jobs");
    if (open === 0) add("open-jobs-zero", "0 open jobs on the site", "data/open-jobs");
    else if (max === null) {
      add("open-jobs-baseline-unknown", `can't check open jobs against the 24 h maximum ${missing}`, "data/open-jobs-drop", { unknown: true });
    } else {
      checked.add("data/open-jobs-drop");
      const incident = state.incidents["data/open-jobs-drop"];
      // Older incidents have the original maximum in their persisted reason.
      const previous = incident?.closedAt == null && incident
        ? incident.reference ?? Number((incident.reason?.match(/\(([\d,]+) →/)?.[1] || "0").replaceAll(",", "")) : 0;
      const reference = Math.max(max, previous);
      if (open < reference * DATA_LIMITS.openJobsDropFraction) {
        add("open-jobs-drop", `open jobs fell by more than half in ${hours(DATA_LIMITS.openJobsWindowMs)} (${n(reference)} → ${n(open)})`, "data/open-jobs", { reference });
      }
    }
  }
  for (const [group, name] of Object.entries(JOB_SOURCE_NAMES)) {
    if (group === "workday" && laptopDown) continue;
    const current = count(data.open_jobs_by_source?.[group]);
    const maximum = count(data.open_jobs_by_source_24h_max?.[group]);
    if (current === null || maximum === null || current > maximum) continue;
    const key = `open-jobs-drop/${group}`, scope = `data/${key}`;
    checked.add(scope);
    const incident = state.incidents[scope];
    const reference = Math.max(maximum, incident?.closedAt == null ? incident?.reference ?? 0 : 0);
    if (reference >= DATA_LIMITS.sourceOpenJobsMinimum && current < reference * DATA_LIMITS.openJobsDropFraction) {
      add(key, `${name} open jobs fell by more than half in ${hours(DATA_LIMITS.openJobsWindowMs)} (${n(reference)} → ${n(current)})`,
        scope, { reference, checkedIntermittently: true });
    }
  }
  const newest = healthTime(data.newest_first_seen, now);
  if (newest === null) add("new-jobs-unknown", `can't check for new jobs ${missing}`, "data/new-jobs", { unknown: true });
  else {
    checked.add("data/new-jobs");
    if (now - newest >= DATA_LIMITS.newJobsWithinMs) {
      add("new-jobs", `no new jobs in ${hours(DATA_LIMITS.newJobsWithinMs)} (newest first seen ${discordTime(newest)})`, "data/new-jobs");
    }
  }
  const snapshot = healthTime(data.postings_snapshot_at, now);
  if (snapshot === null) add("postings-snapshot-unknown", `can't check the website postings snapshot ${missing}`, "data/postings-snapshot", { unknown: true });
  else {
    checked.add("data/postings-snapshot");
    if (now - snapshot >= DATA_LIMITS.postingsSnapshotMaxAgeMs) {
      add("postings-snapshot", `website postings snapshot hasn't refreshed since ${discordTime(snapshot)} (the site turns pay/sponsorship filters off at 48 h)`, "data/postings-snapshot");
    }
  }
}

async function checkAll(event, env, state, storage) {
  const now = Number(event.scheduledTime);
  if (!Number.isFinite(now)) throw new Error("Invalid scheduled timestamp");
  const { targets, invalid } = parseTargets(env);
  const observations = invalid.map((reason, i) => observation(`config/${i}`, "config", ALERT_NAMES.config, reason));
  if (!targets.length) observations.push(observation("config/empty", "config", ALERT_NAMES.config, "no valid targets to monitor"));
  const checked = new Set(["config"]);
  let monitorOk = !observations.length;
  const budget = tickBudget(env, targets, state, now);
  const healthEnabled = env.SOURCE_HEALTH_ENABLED === "true" ||
    (env.SOURCE_HEALTH_ENABLED !== "false" && targets.some((t) => t.repo === DEFAULT_REPO && t.workflow === "pipeline.yml"));
  let health, healthResult;
  if (healthEnabled) {
    try { budget.health(); }
    catch (e) {
      monitorOk = false;
      observations.push(observation("health-budget", "health-budget", ALERT_NAMES.sources, e.message, { unknown: true }));
    }
    if (!observations.some((p) => p.key === "health-budget")) {
      checked.add("health-budget");
      health = await storage.get("health");
      healthResult = checkHealth(health, env, now, state);
    }
  }
  const scans = await Promise.all(targets.map((target) => readTarget(target, budget, now, state)));
  await readOlderRuns(scans, budget, now, state);
  const results = await Promise.all(scans.map((scan) => checkTarget(scan, budget, now, state)));
  if (healthResult) results.push(healthResult);
  for (const result of results) {
    observations.push(...result.observations);
    for (const scope of result.checked) checked.add(scope);
    monitorOk &&= result.monitorOk;
  }
  const scanAt = health?.last_completed_scan * 1000;
  const listed = healthEnabled && Object.keys(health?.sources ?? {}).length && now - scanAt < 30 * MINUTE && scanAt <= now + 5 * MINUTE;
  if (targets.length && !invalid.length) retire(state, new Set(targets.map((t) => t.key)), listed ? health.sources : null, now);
  reconcile(state, observations, checked, now);
  const coverageGaps = results.flatMap(({ coverageKey }) => coverageKey ? [coverageKey] : []);
  const coveragePending = monitorOk && coverageGaps.length > 0 &&
    coverageGaps.every((key) => !state.incidents[key]?.confirmed);
  return { budget, result: { problems: observations.map((p) => p.message),
    targets: targets.map((t) => t.label), monitorOk: monitorOk && !coverageGaps.length,
    ...(coveragePending ? { coveragePending } : {}) } };
}

function monitor(env) {
  if (!env.INCIDENTS) throw new Error("INCIDENTS Durable Object binding is required");
  return env.INCIDENTS.get(env.INCIDENTS.idFromName("monitor-v1"));
}

export async function runScheduled(event, env = {}) {
  // The independent heartbeat reports the monitor's own health, not target incidents.
  await heartbeat(env.HEALTHCHECK_URL, "start");
  try {
    const parsed = new Date(event?.scheduledTime ?? Date.now()).getTime();
    const response = await monitor(env).fetch("https://internal/tick", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scheduledTime: parsed }),
    });
    if (!response.ok) throw new Error(`Incident monitor failed (HTTP ${response.status})`);
    const result = await response.json();
    const failure = result.monitorOk === false && !result.coveragePending ? "Monitor checks failed"
      : result.deliveryOk === false ? "Alert delivery failed" : "";
    await heartbeat(env.HEALTHCHECK_URL, failure ? "fail" : "success", failure);
    return result;
  } catch (error) {
    await heartbeat(env.HEALTHCHECK_URL, "fail", "Worker tick failed");
    throw error;
  }
}

// One named object, one queue for both tick and intake. A JS promise queue is
// necessary: Durable Object requests can otherwise interleave across fetch awaits.
// Durable storage survives restarts; writes precede delivery and include tick ID.
export class IncidentMonitor {
  constructor(ctx, env) { this.storage = ctx.storage; this.env = env; this.queue = Promise.resolve(); }
  fetch(request) {
    const work = this.queue.then(() => this.handle(request));
    this.queue = work.catch(() => {});
    return work;
  }
  async handle(request) {
    const path = new URL(request.url).pathname;
    if (path === "/status" && request.method === "GET") {
      const state = await this.storage.get("state") || emptyState();
      const now = Date.now();
      const components = parseTargets(this.env).targets.map((target) => {
        const data = state.targetStatus?.[target.key];
        const stale = target.scheduled && (!data?.successAt || now - data.successAt >= target.staleMs);
        const checkStale = !data?.checkedAt || now - data.checkedAt >= 30 * MINUTE;
        const current = checkStale ? "unknown" : stale && data.runState === "operational" ? "degraded" : data?.runState || "unknown";
        const id = target.workflow === "watch.yml" ? "discord-bot" : target.workflow.replace(/\.ya?ml$/, "");
        const iso = (n) => Number.isFinite(n) ? new Date(n).toISOString() : null;
        return { id, name: target.label, state: current, last_run_at: iso(data?.lastRunAt),
          last_success_at: iso(data?.successAt), stale, last_check_at: iso(data?.checkedAt),
          detail: checkStale ? "Monitoring data unavailable or stale" : stale ? "Last success is stale" :
            current === "operational" ? (data.pending ? "Run pending; last completed run succeeded" : "Last run succeeded") :
            current === "outage" ? "Workflow disabled or last completed run failed" :
            current === "degraded" && data.overdue ? "Run exceeded its deadline" : "Run status unavailable or in progress" };
      });
      return Response.json({ version: 1, generated_at: new Date(now).toISOString(),
        last_check_at: state.lastTick == null ? null : new Date(state.lastTick).toISOString(), components, days: {} });
    }
    if (path === "/health" && request.method === "POST") {
      let health;
      try {
        const text = await request.text();
        if (text.length > 250_000) return new Response(null, { status: 413 });
        health = JSON.parse(text);
      } catch { return new Response(null, { status: 400 }); }
      if (!validHealth(health)) return new Response(null, { status: 400 });
      const previous = await this.storage.get("health");
      if (previous && health.last_completed_scan < previous.last_completed_scan) return new Response(null, { status: 409 });
      await this.storage.put("health", health);
      return new Response(null, { status: 204 });
    }
    if (path !== "/tick" || request.method !== "POST") return new Response(null, { status: 404 });
    const event = await request.json();
    const state = await this.storage.get("state") || emptyState();
    if (state.lastTick != null && event.scheduledTime <= state.lastTick) return Response.json(state.result);
    const { budget, result } = await checkAll(event, this.env, state, this.storage);
    state.lastTick = event.scheduledTime;
    state.result = { ...result, deliveryOk: false };
    const save = () => this.storage.put("state", state);
    await save(); // Outbox and tick replay protection are durable before any POST.
    state.result.deliveryOk = await deliverPending(state, this.env, event.scheduledTime, save, budget.send, budget.remaining);
    await save();
    return Response.json(state.result);
  }
}

function validHealth(health) {
  // Optional check inputs are validated when used so unknown evidence leaves
  // the rest of the snapshot usable through either deployment order.
  return health && typeof health.last_completed_scan === "number" && Number.isFinite(health.last_completed_scan) &&
    health.last_completed_scan > 0 && health.last_completed_scan * 1000 <= Date.now() + 5 * MINUTE &&
    health.sources && typeof health.sources === "object" && !Array.isArray(health.sources) &&
    Object.keys(health.sources).length > 0 && Object.keys(health.sources).length <= 1000 &&
    Object.entries(health.sources).every(([key, r]) => key.length <= 500 && r && typeof r.ok === "boolean" &&
      ["failing_since", "laptop_unavailable_since", "unavailable_since"].every((k) => r[k] == null || (typeof r[k] === "number" && Number.isFinite(r[k]) && r[k] > 0)));
}

export { DEFAULT_REPO, DEFAULT_TARGETS, WORKFLOW, parseTargets };
export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/status.json" && request.method === "GET") {
      const response = await monitor(env).fetch("https://internal/status");
      return new Response(response.body, { status: response.status, headers: { "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" } });
    }
    if (new URL(request.url).pathname !== "/health" || request.method !== "POST") return new Response(null, { status: 404 });
    if (!env.PIPELINE_HEALTH_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.PIPELINE_HEALTH_TOKEN}`) {
      return new Response(null, { status: 401 });
    }
    return monitor(env).fetch(request);
  },
  async scheduled(event, env, ctx) {
    const work = runScheduled(event, env);
    if (ctx?.waitUntil) ctx.waitUntil(work);
    else await work;
  },
};
