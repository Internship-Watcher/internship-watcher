# Internship pinger

Cloudflare cron invokes this Worker every 10 minutes. It dispatches the pipeline
and legacy Discord bot every tick, dispatches postings every 12 hours, and monitors workflows and pipeline source health.
Cloudflare cron and GitHub schedules are best effort, **not a ten-minute execution
or notification guarantee**.

## Coverage and deadlines

| Default target | Dispatch | Successful completion age | GitHub schedule age |
| --- | --- | --- | --- |
| `Internship-Watcher/internship-watcher:pipeline.yml` | Every tick | 25 minutes | 30 minutes |
| `Internship-Watcher/internship-watcher:postings.yml` | Every 12 hours | 14 hours | 14 hours |
| `avyukthNarra/internship-watcher-discord:watch.yml` | Every tick | 30 minutes | 30 minutes |
| `Internship-Watcher/internship-watcher:website.yml` | Never | Event driven; no absence deadline | None |
| `Internship-Watcher/internship-watcher:test.yml` | Never | Event driven; no absence deadline | None |
| `Internship-Watcher/internship-watcher:source-doctor.yml` | Never | Event driven; no absence deadline | None |

All targets default to branch `main`, a **20-minute queue/wait deadline** and a
**30-minute running deadline**. Checks are independent: a newer success cannot
hide a failed/cancelled/timed-out run, an older stuck run, a disabled workflow,
or an unhealthy primary schedule. A missing or late fallback GitHub cron is a
Worker log warning, not a Discord incident, while dispatch succeeds, the workflow
is enabled and a recent completion is healthy. Postings dispatches 12 hours after its last successful dispatch (retrying failures on the next tick); its fallback GitHub cron runs at 03:23 and 15:23 UTC.
Only the original queued attempts of the three Dec 7 GitHub ghost runs listed in
`GHOST_QUEUES` are ignored; remove those exceptions when GitHub clears them.
Failure runs are keyed by run ID **and attempt**. Completed `skipped`
and `neutral` runs are not failures: source-doctor's opt-in condition can
legitimately skip it. Monitoring does not prove that variable is enabled.
Website CI checks are **not hosting-provider deployment monitoring**.

The Worker reads workflow state, recent runs of all statuses, the most recent
success and scheduled run, and separately queued/running/waiting/pending/requested
runs. Each paginated list is capped at five pages of 100. Initial failure history
covers **24 hours**; older unobserved failures are outside coverage. Open failures
remain open after aging out of history until a later success is observed.
API/JSON/schema/pagination errors and unknown/future timestamps are explicit
problems, not silent green status.

### Source health

After saving health in Supabase, `pipeline.py` sends source keys,
status flags, counts and timestamps to authenticated `POST /health`.
No jobs, error bodies, database credentials or private artifacts are sent.
The latest snapshot lives in the Durable Object; the raw snapshot is not public.
Older snapshots cannot overwrite newer ones.

After a source has returned postings, the Worker alerts when its raw results
stay empty for **72 hours** for a company board or **5 hours** for SimplifyJobs
or vanshb03. A Jobright page without rows already counts as a failed source, which
alerts after 5 hours. Raw results are measured before job
filters. A successful empty scan starts the clock, and a successful nonempty
scan clears it. HTTP 304s, failed or skipped scans, and stale laptop results
leave the clock unchanged and supply no evidence for a new alert or recovery.
Workday uses the laptop's observation timestamp, so rereading a snapshot cannot
extend the measured period. Updating the laptop collector makes its existing
`total` field available for successful empty results. Older laptop snapshots
with an empty job list and no total leave the raw count unknown.

The pipeline sends these optional fields on source records with usable evidence:

| Field | Meaning |
|---|---|
| `empty_since` | Unix seconds when the empty streak began. `0` means the scan returned postings. |
| `raw_scan_at` | Unix seconds when the raw result was observed. |
| `empty_grace_hours` | `5` for lists. Company boards use the default of 72 hours. |

More than ten company-board notifications of the same kind in a tick share one
Discord message. Each board keeps its own incident and recovery state.

### Job data

Runs can succeed and still leave the job data wrong. Each pipeline run adds a
`data` object to its health summary (Supabase `health.json` and `POST /health`),
read cheaply after its writes:

| Number | Read | Worker alerts (**Job data**) when |
|---|---|---|
| `open_jobs` | visible feed groups last seen in the site's 45-day activity window | it is 0 |
| `open_jobs_24h_max` | highest `open_jobs` in the last 24 h, from hourly buckets kept in `health.json` (no query) | `open_jobs` is below half of it |
| `newest_first_seen` | `max(jobs.first_seen)` (from `jobs_first_seen_idx`) | nothing new in 24 h |
| `postings_snapshot_at` | the one `posting_snapshot` row's `generated_ms` | older than 36 h (the site turns pay/sponsorship filters off at 48 h) |
| `open_jobs_by_source` | visible feed counts in the same site window, keyed by Greenhouse, Ashby, Lever, SmartRecruiters, Workday, SimplifyJobs, vanshb03 and Jobright source IDs | a group's count is below half its 24 h maximum, with a baseline of at least 50 |
| `open_jobs_by_source_24h_max` | highest hourly count over 24 h for each group, kept in `health.json` | used for the source-group comparison above |

Thresholds are `DATA_LIMITS` in `worker.js` (the 24 h window is also
`OPEN_JOBS_BASELINE_SECONDS` in `source_health.py`). A failed read is sent as `null`
and never fails the run. A `null`, invalid or missing number is unknown: the Worker
raises a "can't check …" incident instead of a data-wrong one and does not clear
an open data incident. A pipeline that sends no `data` at all raises one
"can't check job data" incident, so roll out the pipeline before the Worker.
These incidents use the usual confirm, hourly reminder and Resolved flow. Zero is
confirmed independently, including when the baseline is unavailable. A drop stays
open through zero or an unknown baseline and clears only after two checks with a
positive count at least half of a valid maximum. An unknown comparison resets that
recovery streak; other data checks continue. The rolling maximum can fall as older
counts leave the 24 h window. An active drop retains its pre-drop maximum across restarts; recovery requires a positive count at least half of that reference, even after the rolling maximum falls.

The quiet-source and source-group fields are optional during rollout. The Worker
silently leaves a check unknown when its evidence is missing or invalid. A
laptop-wide outage pauses both new Workday checks. Deploy the pipeline first to
start collecting evidence, then deploy the Worker. Either order is compatible.

## Public status

Unauthenticated `GET /status.json` returns version 1 component status from the latest
persisted check, with run and success times, stale flags and check times. Responses
allow cross-origin reads and cache for 60 seconds; the endpoint performs no GitHub
requests. Missing or older-than-30-minute checks are unknown; scheduled targets
whose latest success exceeds their deadline are stale. The endpoint exposes no
credentials, URLs, incident IDs or raw health data. Daily history, source summaries
and incidents are not yet provided; consumers should treat them as unavailable.

## Independent Worker heartbeat

Create a healthchecks.io check with a **10-minute period** and **20-minute grace**,
then configure email integrations for Sai and Avy. Store its private ping URL as
the Worker secret `HEALTHCHECK_URL` using `wrangler secret put HEALTHCHECK_URL`.
Do not commit or share the URL. If the secret is unset, heartbeat requests are disabled.

Healthchecks only covers a dead or mute Worker; Discord `#alerts` is the one
place for failures. Each tick sends a start ping, then success once the tick has
run and any required Discord alert was delivered, even if a check failed (for
example a one-off dispatch error): the incident monitor confirms that on the next
tick and alerts in Discord. A failure ping is sent only when Discord can't tell
anyone: the tick crashing or the incident monitor erroring ("Worker tick failed"),
or Discord delivery failing ("Alert delivery failed"). Heartbeat requests have a
short timeout; failed pings do not interrupt the Worker, and a missing heartbeat
can alert after the grace period. A successful heartbeat confirms the monitor ran
and delivered any required alert, not that every monitored workflow is healthy. Verify the email
destinations and missed-heartbeat alert after configuring the check.


## Deploy

- Any individual source failing for **5 hours** is a problem, even if the overall
  pipeline succeeds. Blocked/skipped boards also retain an outage start; routine
  Workday hourly throttling does not start an outage.
- `workday:laptop-results` becomes a problem as soon as the pipeline reports it
  stale/missing/invalid. Its existing freshness window is 3 hours. The Worker
  does **not** wait the additional 12-hour nonfatal classification used in the
  Supabase health summary. Missing results do not prove the laptop is powered off.
- Missing/invalid health or a last completed scan at least **30 minutes** old is
  a separate problem. Unavailable data cannot clear an existing source outage;
  a laptop-wide outage cannot clear an already failing individual Workday board.
- Source checks default on when this repository's `pipeline.yml` is a target.
  `SOURCE_HEALTH_ENABLED=true` enables them for custom target lists; `false`
  explicitly disables them for staged rollout. Without the handoff configured,
  enabled source monitoring correctly reports health as missing.

### Alert wording

Messages in `#alerts` use one of three prefixes: `🔴 Problem:`, `⏰ Still failing:`
(the hourly reminder, with how long it has lasted) and `✅ Resolved:` (with how long
it lasted, or "a later run succeeded" for a failed run). Targets show friendly
names (`Pipeline`, `Website postings refresh`, `Discord bot (legacy)`, `Job sources`,
`Alert Worker config`); the map is `ALERT_NAMES` in `alert-text.js`, and targets
not in it keep their `repo/workflow.yml` label. Times use Discord's `<t:…>` markup,
so each reader sees their own time zone.

### Confirmation, delivery and recovery

A problem must still exist on a **later tick at least 10 minutes after first
observation** before alerting. This is a re-check, not an automatic rerun of a
monitor-only workflow. Frequently dispatched targets naturally get another run.
Transient API/source errors can recover silently. Failed runs followed by success
between polls are still confirmed and reported from history.

One named SQLite Durable Object (`monitor-v1`) serializes concurrent ticks and
stores incidents and a notification outbox. Replayed/out-of-order scheduled times
do not dispatch again or count as confirmation. Each confirmed incident sends an
initial alert, a reminder after each **hour since successful delivery**, and
**one Resolved message after two healthy observations at least 10 minutes apart**.
Unknown observations do not count as recovery. Run-failure recovery requires a
later success; historical run tombstones remain for 7 days. A workflow taken off `TARGETS`,
or a board missing from health reports for 30 minutes, closes quietly with no all-clear.

Outbox events persist **before** Discord delivery. Missing webhook, HTTP errors
and timeouts never mark an event sent. Retry occurs on the next distinct cron
tick (10-minute backoff), even if the underlying problem recovered. Initial alerts
precede their queued all-clears. At most 14 messages are attempted per tick;
excess stays queued. New alerts and all-clears go before reminders, oldest first. Event IDs remain internal; messages suppress link previews. Discord has no idempotency
key: acceptance followed by a lost response, or a crash before recording delivery,
can still duplicate a message. This is **not exactly-once delivery**.

The independent Worker heartbeat is a separate integration. These alerts alone
cannot notify through a broken webhook or a stopped cron. `runScheduled()` returns
`monitorOk` (checks succeeded, independent of known target outages) and `deliveryOk`
(all due messages delivered). Missing binding/storage failures throw. The simple
scheduled handler remains compatible with a heartbeat wrapper around that call.

## Target configuration

Deploys preserve dashboard variables (`keep_vars = true`). Review `TARGETS` before rollout: a two-workflow override will not monitor the four additional default workflows.

`TARGETS` replaces defaults: comma-separated `owner/repo:workflow.yml` entries.
If only legacy `REPO` is set, only its `watch.yml` is targeted and dispatched.
Delete stale overrides to restore **all six** defaults. Unknown/custom workflow
names default to **monitor-only, event driven**; adding CI must not dispatch it.

Optional `TARGET_CONFIG` JSON overrides metadata **for listed targets**:

```json
{
  "Internship-Watcher/internship-watcher:postings.yml": {
    "branch": "main",
    "scheduled": true,
    "dispatch": true,
    "staleMinutes": 840,
    "scheduleMinutes": 840,
    "queueMinutes": 20,
    "runningMinutes": 30
  }
}
```

Deadlines must be positive numbers. Invalid entries/configuration alert after
confirmation. Names `pipeline.yml`, `postings.yml` and `watch.yml` default to dispatch,
including legacy overrides; others are opt-in. Checks cover the chosen branch,
not every PR branch. Removing a target/source does not count as recovery of an
existing incident: unobservability is not evidence that the problem is fixed.

## Owner setup and rollout

**No infrastructure or settings are created by these tests or code changes.**

1. Provision the **`INCIDENTS` Durable Object binding** to exported class
   **`IncidentMonitor`**, using SQLite storage. `wrangler.toml` declares this
   binding and migration `v1-incidents` (`new_sqlite_classes`). The owner applies
   them during rollout. No KV namespace ID or **database migration** is needed.
   Keep the binding, named object and storage: deleting/renaming loses dedupe and
   pending notifications. There is no stateless fallback.
2. Configure Worker secrets `GH_PAT` (repository-scoped Actions read/write; write
   needed only for dispatched targets) and `DISCORD_WEBHOOK_URL`. Check PAT expiry
   and access to the legacy repository. Missing webhook leaves messages pending
   and makes `deliveryOk` false.
3. Configure the same strong random **`PIPELINE_HEALTH_TOKEN`** secret in the
   Worker and GitHub's **production environment**. Set the GitHub environment
   variable **`PIPELINE_HEALTH_URL`** to `https://<worker-host>/health`. The workflow
   imports both. HTTPS is required; redirects are disabled to protect credentials.
4. Enable the intake hostname. `workers_dev = true` supplies a Workers.dev URL;
   a custom route can be used instead. All requests except authenticated
   `POST /health` return 404/401. No PAT or database credentials go in this request.
5. **Subrequest budget:** the Free plan allows 50 subrequests per invocation. The six
   default targets use about 32 GitHub requests per tick (a test caps it at 40), which
   leaves room for Discord and the heartbeat. Each extra target adds about 5; check the
   budget before adding targets.
6. Verify deployed targets, cron, permissions, source handoff, webhook recipient
   and the independent heartbeat. Test a real failure/recovery, missing health,
   and rejected Discord delivery using a nonproduction canary. Mocked tests do
   not prove actual recipients receive alerts.

Local pipeline runs with **both** handoff settings absent skip export. Partial
configuration, insecure URL or exhausted delivery fails the pipeline. Export
makes three attempts with a 20-second timeout and 1/2-second backoff; it never
logs secret-bearing response/exception text. Failed DB sync does not emit a
healthy snapshot: workflow failure and aging health cover it.

## Tests

These tests need no external service, production database or deployment:

```sh
python3 -m unittest discover -s tests -v
node --test internship-pinger/worker.test.js
```

Fake clocks cover cadence boundaries, pagination, hidden failures, stuck runs,
concurrent/replayed ticks, durable restart, unknown timestamps/API data,
disabled/schedule-vs-dispatch, monitor-only event workflows, source/laptop health,
authentication, webhook failures/timeouts, reminders and confirmed recovery.
