# Alert Worker (`internship-pinger`)

A Cloudflare Worker that runs every 10 minutes. It starts the scheduled workflows, checks that they and the job sources are healthy, and posts problems to the Discord `#alerts` channel.

Cloudflare's and GitHub's timers are best effort, so neither guarantees a run every ten minutes.

## What it watches

### Workflows

| Workflow | Starts it | Alerts if no success in | GitHub's own schedule |
| --- | --- | --- | --- |
| `internship-watcher:pipeline.yml` | Every tick | 25 minutes | 30 minutes |
| `internship-watcher:postings.yml` | Every 12 hours | 14 hours | 14 hours |
| `internship-watcher-discord:watch.yml` (the old bot) | Every tick | 30 minutes | 30 minutes |
| `internship-watcher:website.yml` | Never | No limit | None |
| `internship-watcher:test.yml` | Never | No limit | None |

These are the built-in defaults. Our live Worker sets [`TARGETS`](#configuration) to the four `internship-watcher` workflows, so it leaves the old bot out.

For each one, on branch `main`, it also alerts when:

- a run fails, is cancelled or times out. A newer success doesn't hide it;
- a run waits over **20 minutes** to start, or runs over **30 minutes**;
- the workflow is turned off, can't be started, or GitHub's answer can't be read.

Skipped and neutral runs aren't failures. A late GitHub schedule is only logged while the Worker's own starts are working. `website.yml` is a code check, so this **doesn't watch the hosted website**.

Failures are found up to **24 hours** back. An open failure stays open until a later run succeeds. Three GitHub runs from December 7 that are stuck as queued are ignored through `GHOST_QUEUES`; remove them once GitHub clears them.

### Job sources

After each run, `pipeline.py` sends source names, status, counts and times to `POST /health`. It sends no jobs, error text or credentials. The Worker alerts when:

- a source has been failing for **5 hours**, even if the pipeline run succeeded;
- the laptop's Workday results are over **3 hours** old. This is one alert, not one per board, and it doesn't prove the laptop is off;
- the last completed scan is over **30 minutes** old, or the report is missing;
- a source that used to return postings has been empty for **72 hours** (company board) or **5 hours** (SimplifyJobs, vanshb03, HackedRico, USAJOBS). The pipeline closes an empty board's jobs at 96 hours, so the alert comes first.

Empty is measured before our job filters. Unchanged (HTTP 304), failed, skipped and stale scans neither start nor clear that clock. For Workday it uses the time the laptop looked.

### Job data

A run can succeed and still leave the data wrong, so each report also has a `data` section:

| Number | What it is | Alerts when |
| --- | --- | --- |
| `open_jobs` | Open jobs the site shows (last 45 days) | It is 0, or below half of its 24-hour high |
| `open_jobs_24h_max` | That 24-hour high, kept in `health.json` | – |
| `newest_first_seen` | When the newest job was found | Nothing new in 24 hours |
| `postings_snapshot_at` | Age of the website's full posting scan | Over 36 hours. Full-scan coverage expires at 48 |
| `database_bytes` | Size of the Supabase database (500 MB is free) | It reaches 250 MB. Clears below 240 MB |
| `alerts` | Whether job alerts can send, and when the sender last ran | The sender stopped itself (Discord flagged the bot or rejected its token), a run failed, or sending is on and nothing has run for an hour. Quiet when a person turned sending off |
| `open_jobs_by_source`, `open_jobs_by_source_24h_max` | The same counts for each source type | A type is below half its high, if that high is at least 50 |

The limits are `DATA_LIMITS` in `worker.js`. The 24-hour window must match `OPEN_JOBS_BASELINE_SECONDS` in `source_health.py`.

A missing or invalid number counts as unknown. For the overall numbers, the Worker says it "can't check" rather than calling the data wrong. For a single source type, or a pipeline too old to send `database_bytes`, it stays quiet. Unknown never clears an open problem. A drop clears only once the count is back to at least half of the high from before it.

## How alerts work

- **Confirming:** a problem must still be there at least **10 minutes** later before it alerts. Gaps in GitHub's run history must be seen in **three** checks.
- **Reminders:** every hour while it lasts.
- **Resolved:** one message, after two healthy checks at least 10 minutes apart. Unknown doesn't count as healthy.
- **Grouping:** more than ten company boards with the same problem share one message.
- **Removed items:** a workflow taken off `TARGETS`, or a board missing from reports for 30 minutes, closes without a message.

Messages start with `🔴 Problem:`, `⏰ Still failing:` or `✅ Resolved:`. Friendly names are in `ALERT_NAMES` in `alert-text.js`, and times show in each reader's time zone.

Messages are saved before they are sent, and retried on the next tick if Discord fails. At most 14 go out per tick, with problems and resolutions before reminders. If Discord accepts a message but its answer is lost, that message can be posted **twice**.

All of this is stored in one Durable Object named `monitor-v1`. Renaming or deleting it loses the alert history and any unsent messages.

## Public status

`GET /status.json` needs no sign-in. Use it to check a deployment. It shows each workflow's state, last run, last success and last check, from the latest saved check. It is cached for 60 seconds and never calls GitHub. A check over 30 minutes old shows as unknown.

It never includes credentials, links or raw health data. Daily history isn't available yet.

`POST /health` needs the shared token (401 without it). Every other address returns 404.

## Heartbeat

Discord alerts can't tell you that the Worker itself has stopped, so healthchecks.io covers that:

1. Create a check with a **10-minute period** and **20-minute grace**, and add email alerts for Sai and Avy.
2. Save its ping URL with `wrangler secret put HEALTHCHECK_URL`. Don't commit or share it. Without it, no pings are sent.
3. Confirm that a missed ping really sends an email.

Each tick sends a start ping, then success or failure. It sends **failure** when:

- the Worker couldn't do its own checks, such as when GitHub can't be read, a workflow couldn't be started, or the health report is missing ("Monitor checks failed");
- Discord delivery failed ("Alert delivery failed");
- the tick crashed ("Worker tick failed").

A workflow that failed is a Discord alert, not a heartbeat failure. A gap in GitHub's history doesn't fail the heartbeat until it is confirmed.

## Setup and deploy

Merging doesn't deploy the Worker. The owner deploys it by hand. Deploy the pipeline first and let it run once, so the numbers a new check needs already exist.

1. **Storage:** `wrangler.toml` sets up the `INCIDENTS` Durable Object (class `IncidentMonitor`, migration `v1-incidents`). There is no KV or database to create.
2. **Secrets on the Worker:** `GH_PAT` (Actions read and write on these repositories, including the old bot's), `DISCORD_WEBHOOK_URL`, `PIPELINE_HEALTH_TOKEN` and `HEALTHCHECK_URL`. Check when `GH_PAT` expires.
3. **GitHub `production` environment:** the same `PIPELINE_HEALTH_TOKEN` as a secret, and `PIPELINE_HEALTH_URL` as a variable set to `https://<worker-host>/health`. It must be HTTPS.
4. **Dashboard variables:** a deploy keeps them (`keep_vars = true`), so check `TARGETS` first. An old value there replaces the five defaults.
5. **After deploying:** open `/status.json` and check for a recent `last_check_at`. Check the timer, a test alert and the heartbeat too. The automated tests use fakes, so they can't prove that a real message arrives.

If both health settings are missing, as in a local run, the pipeline skips sending. If only one is set, the URL isn't HTTPS, or three tries fail, the pipeline run fails.

## Configuration

**`TARGETS`** replaces the default list with comma-separated `owner/repo:workflow.yml` entries. Delete it to go back to all **five** defaults. `pipeline.yml`, `postings.yml` and `watch.yml` are started by the Worker; any other name is only watched. If only the old `REPO` setting exists, only that repository's `watch.yml` is used.

**`TARGET_CONFIG`** changes settings for listed targets:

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

Times must be above zero. Invalid settings raise an alert.

**`SOURCE_HEALTH_ENABLED`** turns the source and data checks on (`true`) or off (`false`). They are on by default when this repository's `pipeline.yml` is a target.

**Request limit:** Cloudflare's free plan allows 50 requests per tick, and the Worker counts its own to stay inside it. It keeps room for starting workflows, waiting messages and two new alerts. The defaults need at least 25 GitHub requests, and a long run history uses more, so there is little room for extra targets. Each one adds at least four. When a workflow has a long history, the Worker takes turns looking for older unfinished runs, so finding one can take a few ticks. If the limit cuts any other check short, the Worker reports incomplete coverage instead of guessing.

## Tests

No outside service is needed:

```sh
node --test internship-pinger/worker.test.js
```
