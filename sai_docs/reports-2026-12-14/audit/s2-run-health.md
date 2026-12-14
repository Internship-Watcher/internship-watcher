# S2 - GitHub Actions run health (read-only audit, 2026-12-14 ~16:50 UTC)

Window: runs created since 2026-12-07 00:00Z (about 7.7 days, slightly more than 7). Source: `gh api .../actions/runs`. Full run lists were fetched in two slices because the API caps a filtered query at 1000 results. Only 2 log-free job lookups were made; no logs downloaded.

## Cloudflare Worker `internship-pinger`: ALIVE

- Pipeline repo: 1109 `workflow_dispatch` runs in the window, median interval 10.0 min, last dispatch **2026-12-14 16:40:13Z**, 144 per day on every full day, no gaps above 25 min (largest gap between dispatches: 10 min).
- Bot repo: identical (1109 dispatches, last 16:40:13Z, no gaps above 25 min).
- Dispatch cadence is clean on the :00/:10/:20 minute boundaries, so the Worker cron `*/10` is firing reliably. The Worker's alert path could not be verified from run data (it has produced no failed runs to alert on).
- The GitHub `schedule:` trigger is the opposite: 14 runs in the window in each repo (about 2 per day, 9 to 17 hours apart). This confirms it is a best-effort fallback only and must not be documented as a ten-minute guarantee.

## Repo 1: avyukthNarra/-internship-watcher

| Workflow | State | Verdict |
|---|---|---|
| Supabase Job Pipeline (`pipeline.yml`) | active | HEALTHY, with 2 zombie queued runs. 1123 runs: 1109 dispatch + 14 schedule, 1121 success, 0 failure, 0 cancelled, 2 stuck queued. Median duration 33 s (min 17 s, max 520 s). |
| Tests (`test.yml`) | active | HEALTHY. 8 runs (4 push, 4 PR) all success, median 37 s. Last failure 2026-12-02 (see below). |
| Website (`website.yml`) | active | HEALTHY but branch-only. 6 runs (3 push, 3 PR) on 2026-12-13, all success, median 51 s. File exists only on `frontend-sai`/PR branches, not on `main`. |
| Source Doctor (`source-doctor.yml`) | active | NEVER RUN (0 runs ever). Event-driven (dispatched by the bot's watch.yml on a source-down issue, or by labeling). Expected to be idle. |
| Refresh website postings (`postings.yml`) | not registered | NOT ON MAIN. Exists only in the `frontend-sai` worktree/branch; the workflow API does not list it. It has `if: github.ref == refs/heads/main` and cron `23 3,15 * * *`, so it has never run and cannot until merged to main. |
| checkout v7 probe (temporary) | active | Leftover. 1 run on 2026-11-25. Should be deleted. |
| Workday probe (temporary) | active | Leftover. 1 run on 2026-11-25. Should be deleted. |
| Dependabot Updates | active | HEALTHY. 14 runs all-time, latest success 2026-12-09. |

## Repo 2: avyukthNarra/internship-watcher-discord

| Workflow | State | Verdict |
|---|---|---|
| Internship Watcher (`watch.yml`) | active | HEALTHY, with 1 zombie queued run. 1123 runs: 1109 dispatch + 14 schedule, 1122 success, 0 failure, 0 cancelled, 1 stuck queued. Median duration 34 s (max 550 s). |
| Tests (`test.yml`) | active | IDLE, healthy. 4 runs all-time, last 2026-12-01, all success. |
| Source Doctor (`source-doctor.yml`) | active | NEVER RUN (0 runs ever). Event-driven. Expected idle. |
| Test Ping (`test-ping.yml`) | active | NEVER RUN (0 runs ever). Manual-only presumably. |
| Dependabot Updates | active | HEALTHY. Latest success 2026-12-10. |

No workflow in either repo is disabled (no `disabled_inactivity` or `disabled_manually`).

## Per-workflow detail

### Pipeline (`pipeline.yml`)
- Trigger mix (7 days): 1109 dispatch (98.8%), 14 schedule (1.2%), 0 push. Per day: dispatch 144 each full day (101 on Dec 14 up to 16:40), schedule 1 to 2 per day.
- Median interval: 10 min overall and for dispatch; 13.3 h for schedule alone.
- Longest gap between successful runs: **30 min, 2026-12-07 19:10:13Z to 19:40:13Z** (caused by the stuck 19:20 and 19:30 dispatches). Every other gap is 10 min.
- Counts: success 1121 (incl. the 14 schedule), failure 0, cancelled 0, queued 2.
- Latest failure ever of this workflow: none (0 failed runs; 18 cancelled and 4 startup_failure under the legacy name "Internship Watcher" in this repo date from Jul to Nov 2026, last startup_failure 2026-11-11 20:40Z, last cancelled 2026-10-05).

### Bot (`watch.yml`)
- Same shape as the pipeline: 1109 dispatch, 14 schedule, median 10 min, longest success gap **20 min, 2026-12-07 19:10:13Z to 19:30:13Z** (stuck 19:20 run), then normal.
- Latest failure: run 46771935851, dispatch, 2026-12-01 23:40Z, job `watch`, failed step "Run watcher" (3 failures all-time: also 2026-12-01 04:20Z dispatch and 2026-12-01 00:19Z schedule). Nothing failed in the last 13 days. Root cause not confirmed (logs not downloaded).

### Tests (repo 1)
- Latest failure: run 46829793021, `pull_request` on branch `frontend-redesign`, 2026-12-02 07:05Z, job `db`, failed step "Run python -m unittest discover -s tests -v" (unit test failure on a PR branch; later runs on 2026-12-12 to 14 are all green). 7 failures all-time, all on PR/branch pushes from Nov 29 to Dec 2.

### Stuck / queued runs (all older than 1 hour)
| Run id | Repo | Workflow | Created | Age at 2026-12-14 16:48Z |
|---|---|---|---|---|
| 47900093443 | pipeline | Supabase Job Pipeline | 2026-12-07 19:20:13Z | 6 d 21 h 28 m |
| 47900841441 | pipeline | Supabase Job Pipeline | 2026-12-07 19:30:13Z | 6 d 21 h 18 m |
| 47900093450 | bot | Internship Watcher | 2026-12-07 19:20:13Z | 6 d 21 h 28 m |

All three are `workflow_dispatch` from the Worker, attempt 1, head SHA 12811b62, with zero jobs created (never assigned a runner). Sibling runs created immediately before and after succeeded, so this looks like a GitHub-side dispatch glitch around 19:20 to 19:30Z on Dec 7 (the bot lost one run, the pipeline lost two). No other queued/in_progress/waiting runs exist. Not cancelled per instructions. They do not block newer runs.

## Website
No public URL appears in `site/README.md`, `HANDOFF.md` or `internship-pinger/README.md` (only `<vercel-domain>` placeholders and the Supabase project URL). `workers_dev = false`, so the Worker has no public URL either. Per instructions, no curl was done. The website has not provably been deployed from this evidence; the postings refresh workflow that feeds it has never run on main.

## Problems found
1. Three zombie queued runs (47900093443, 47900841441, 47900093450) stuck for almost 7 days.
2. `postings.yml` ("Refresh website postings") and `website.yml` are not on `main`; `postings.yml` has never run, and per HANDOFF the site's posting filters disappear after 48 h without a refresh once deployed.
3. GitHub `schedule` fallback fires only about 2 times a day per repo, so if the Worker dies the pipeline would run roughly every 12 hours, far from the 10 minute target and enough to trip freshness alerts.
4. Two leftover temporary workflows (`checkout v7 probe`, `Workday probe`) are still registered.
5. Source Doctor in both repos and Test Ping have never run, so the auto-fix path is untested end to end. A source-down issue has not triggered it in 7 days.
6. Run counts are heavy: about 1989 pipeline and 1988 bot runs all-time, roughly 3,200 dispatches per week across both repos. Not a failure, but it is the Worker plus a very low-cost 30 s job, fine for a public repo and free minutes.
7. Not verified: whether the Worker's own failure/stale alert delivery works (no failing runs exist to trigger it), and the 520 s and 550 s maximum duration runs were not investigated.

## Action items for Sai
1. Cancel the 3 zombie runs (or leave; they are harmless): `gh run cancel 47900093443 47900841441 -R avyukthNarra/-internship-watcher` and `gh run cancel 47900093450 -R avyukthNarra/internship-watcher-discord`. (Not done here, read-only.)
2. Decide when to merge frontend-sai to main so `postings.yml` and `website.yml` register; then run "Refresh website postings" once on main and confirm it succeeds before setting `POSTING_INDEX_SOURCE=supabase`.
3. Delete the two temporary probe workflows/files (`checkout-v7-probe.yml`, `workday-probe.yml`) if their purpose is done.
4. Keep the Worker deployed; consider an external heartbeat (e.g. a stale-run alert that does not depend on the same Worker) because the fallback schedule is too slow to rescue a dead Worker.
5. Optionally dispatch Source Doctor once with a test issue to prove it works, and glance at the 2026-12-01 bot failures if the cause matters (run 46771935851).
6. Provide the production website URL (not found in the repo) if you want it health-checked.
