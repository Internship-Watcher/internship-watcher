# Internship pinger

This Cloudflare Worker runs every 10 minutes. On each tick it checks configured workflows on `main` for failures and stale
successes. It dispatches the pipeline and Discord workflows every 10 minutes;
the posting refresh runs on its own twice-daily GitHub schedule. GitHub's own `schedule:` trigger is best effort
(runs have arrived 6–9 hours apart), so this Worker is what keeps them on a
10-minute cadence.

By default it monitors these targets:

| Target | Purpose |
| --- | --- |
| `Internship-Watcher/internship-watcher:pipeline.yml` | Supabase pipeline (website data) |
| `Internship-Watcher/internship-watcher:postings.yml` | Website posting snapshot refresh (monitor only) |
| `avyukthNarra/internship-watcher-discord:watch.yml` | Legacy Discord bot |

Override the list with the `TARGETS` variable: comma-separated
`owner/repo:workflow.yml` entries. If only the older `REPO` variable is set,
the Worker targets that repository's `watch.yml`, as before. Invalid entries
are skipped and reported. A failure in one target never stops the others, and
every alert line names its target.

The worker checks the age of the latest successful completion. For `pipeline.yml`
it sends an early warning on the tick when that age is at least 25 minutes
and under 35 minutes. This allows two missed ten-minute updates plus five
minutes of grace. It never dispatches extra runs to compensate.

The first tick in each UTC hour (minutes 00–09) still reports all current
problems together, including stale pipelines, the posting refresh older than
14 hours, and other workflows older than 30 minutes. An early warning on that tick is included only once. Other ticks
send only the early pipeline warning. The worker is stateless, so a missed
tick can skip the early warning and a redelivered event can repeat it.

## Independent Worker heartbeat

Create a healthchecks.io check with a **10-minute period** and **20-minute grace**,
then configure email integrations for Sai and Avy. Store its private ping URL as
the Worker secret `HEALTHCHECK_URL` using `wrangler secret put HEALTHCHECK_URL`.
Do not commit or share the URL. If the secret is unset, heartbeat requests are disabled.

Each tick sends a start ping, followed by success after dispatches, checks, and
any required Discord alert delivery succeed. A dispatch, check, or delivery
failure sends a failure ping. Heartbeat requests have a short timeout; failed
pings do not interrupt the Worker, and a missing heartbeat can alert after the
grace period. A successful heartbeat confirms the monitor ran and delivered any
required alert, not that every monitored workflow is healthy. Verify the email
destinations and missed-heartbeat alert after configuring the check.

## Deploy

Install and authenticate Wrangler, then run these commands from this directory:

```sh
wrangler login
wrangler secret put GH_PAT
wrangler secret put DISCORD_WEBHOOK_URL
wrangler deploy
```

`GH_PAT` must be a fine-grained token limited to the target repositories, with
**Actions: Read and write** (to dispatch and read runs) and an expiry date.
`DISCORD_WEBHOOK_URL` is optional; without it, monitoring still runs and logs
that alert delivery was skipped. Delete any old `REPO` variable in the
Cloudflare dashboard (Worker → Settings → Variables), or the defaults above are
replaced by that single repository. An existing `TARGETS` override must include
`Internship-Watcher/internship-watcher:postings.yml` to monitor the refresh. No HTTP route is required; the cron trigger in
`wrangler.toml` runs it every ten minutes.

Run the local tests with:

```sh
npm test
```
