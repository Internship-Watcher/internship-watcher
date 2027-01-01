# CLAUDE.md — project context for future sessions

## What this is

This repository runs a website and its data pipeline. `README.md` explains how it works and lists the other guides; this file holds the facts and rules a coding session needs. `pipeline.py` uses `watcher.discover()` to read configured company boards and feeds, then syncs jobs and source health to Supabase. The GitHub `*/10` schedule is best effort and must not be documented as a ten-minute guarantee. The legacy Discord bot lives in the separate repository `avyukthNarra/internship-watcher-discord`.

The `internship-pinger` Cloudflare Worker dispatches this repo's `pipeline.yml` every 10 minutes and `postings.yml` every 12 hours. Its built-in defaults also dispatch the legacy Discord bot's `watch.yml` (`internship-watcher-discord`), but the deployed `TARGETS` leaves that out. It alerts on failed or stale runs for each. GitHub's `schedule:` trigger is only a best-effort fallback. Targets are configurable with `TARGETS`; check what is deployed before assuming the Worker is live.

## Architecture facts

- `pipeline.py` is the scheduled entrypoint. `watcher.discover()` fetches configured Greenhouse, Lever, Ashby, Oracle, and Workday boards and the enabled aggregate feeds; `db.py` syncs jobs and defaults to Supabase.
- `job_feeds.py` defines shared board endpoints and feed validation used by discovery and the verifier. `project_config.py` owns configuration validation and shared defaults. `source_health.py` builds health reports without I/O; `pipeline.py` stores a compact summary in Supabase.
- Wayve uses Ashby (`wayve`). Postman moved to Workday and is covered through the aggregate feeds, including an explicit SimplifyJobs company keyword; do not restore its dead Greenhouse entry or claim direct Workday coverage.
- Top-level `terms` is the season filter for every internship source; `simplify.terms` is only a backward-compatible fallback when top-level `terms` is absent. Unknown season terms are retained by default and can be controlled with `keep_unknown_terms`.
- `job_utils.py` canonicalizes URLs while preserving meaningful query parameters. Exact job identities persist. The feed snapshot uses a 30-day window for fuzzy cross-source matches, so `dedup_days` must stay 30.
- The [new grad pipeline](README.md#new-grad-jobs) is on in `config.json`. It uses separate source IDs and closure checkpoints, and needs `20270101001100_new_grad.sql`. The snapshot publishes `kind`, keeps all matching and member identities within that kind, and gives internships display precedence for a shared posting. The database alert claim and batch RPCs select internships.
- The pipeline reads `health.json` in `state_docs`. Its source records use a bounded compressed format with support for legacy JSON, and its last processed laptop scan stays in the top-level `workday_processed` field. Older pipelines can read the marker and will fetch the laptop scan again because the previous source statuses are absent. The Worker receives source health over `POST /health`, and the site reads the published feed. The pipeline exits nonzero for a broad source outage, failed database sync, or failed monitor handoff. [Retention](README.md#job-retention) runs on a best-effort basis.
- GitHub runners are blocked by Workday's Cloudflare (HTTP 429), so the laptop is the only Workday fetch path: `workday_fetch.py --db` writes `public.workday_results` in Supabase through the restricted `workday_laptop` role, and `pipeline.py` reads it when `config.json` sets `"workday_source": "laptop"`. Never commit that role's password. `--out` (local file) and `--dry-run` are for debugging.
- Capped Workday boards close only on laptop detail confirmation (Workday JSON 403/`S22`, or 404 with `S21` or `HTTP_404`); unknown/blocked checks never close. The restricted laptop role reads open IDs from `public.workday_check_candidates` (migration `20261214000400`) and probes at most 50 per run, rotating via ignored local `laptop/.workday_checks.json`; jobs found removed are checked again, in at most half of a run's slots, until the pipeline closes them (Jobright checks work the same way). A board counts as capped when its search returns nothing, its reported total exceeds the jobs read, or it uses `workday_facets` or `workday_searches`. Uncapped boards close after 24 hours of confirmed absence, like other company boards; a board that is empty or suddenly missing most of its jobs waits 96 hours. Update the pipeline reader before the laptop; the laptop rollout steps are in `laptop/README.md`.
- The laptop checks up to 20 missing Jobright listings per run (`JOBRIGHT_BATCH`). At 40 a run Jobright showed its security check, so don't raise it without measuring, and never work around that check. The pipeline rejects a result with more than `MAX_JOBRIGHT_CHECKS` (40).
- Run Workday tests and measurements from a development machine, never the production laptop. If Workday blocks that machine, stop and ask the owner before trying again.
- A Workday board belongs in config only if its site has relevant internships missing from the feeds; re-measure before adding one.
- The laptop stops starting optional Workday and Jobright detail probes 14 minutes into collection to leave time to publish the results. Unprobed IDs remain eligible for later runs.
- Company entries may set `"top": false`: the board is read for coverage, keeps only titles matching an `alert_channels` role keyword, and is excluded from the default top-company list.

## Branches and planning docs

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers branches, checks, versions and releases. Follow it for every change. The branch rules that matter most here: feature branches merge into the developer's own branch (`sai-dev` or `avy-dev`), never straight into `dev` or `main`; never force-add or link to a `*_docs/` folder.

## Deployment facts

- This repository is `github.com/Internship-Watcher/internship-watcher` (public; moved on 2026-12-14 from `avyukthNarra/-internship-watcher`, which now redirects for web and git but not for workflow dispatches). Its `.github/workflows/pipeline.yml` runs `pipeline.py` every 10 minutes on a best-effort schedule and writes to Supabase project `mkphndqkihjanumsyrli`.
- Vercel deploys the [website](site/README.md#hosting-on-vercel) from `main`.
- The opt-in job alert sender runs separately after a successful pipeline run. It uses the restricted `alert_sender` database role and shares the site’s matching code. The [sender guide](sender/README.md) covers setup, switches, and safe rollout.
- `DATABASE_URL` is a secret in this repository's GitHub `production` environment. Do not print or commit its value.

## Working rules

- Verify every new ATS board slug with `verify_boards.py` before adding it. Wrong slugs can 404 silently.
- The verifier checks `config.json` by default; `--company NAME` selects an existing company and `--candidate ATS BOARD` checks a new slug without editing configuration. It exits nonzero on an HTTP or schema failure.
- Never commit runtime state files here. The old Discord bot keeps its own state in its own repository.
- Pipeline job data and its compact health summary live in Supabase. The workflow stages public IDs and links for the [new-job posting scan](site/README.md#pay-and-sponsorship-filters) in runner-local scratch. Do not add private state files or artifacts to the pipeline workflow.
- Do not add SmartRecruiters boards or request its API, including for job descriptions: its `robots.txt` disallows bots like ours. Its jobs can still arrive through the feeds. The unused fetcher stays in `watcher.py` in case they give permission.
- Do not add a new feed merely because it sounds useful. Check for duplication with SimplifyJobs, vanshb03, HackedRico, Jobright, and USAJOBS. vanshb03 was added after measuring that most of its recent postings were absent from SimplifyJobs. See [Short links](README.md#short-links) for publication and cache behavior.
- When behavior changes, update the [matching guide](CONTRIBUTING.md#making-a-change) in the same PR. Say each thing in one place and link to it.
- Record user-visible changes (new sources, config keys, behavior changes, fixes) in `CHANGELOG.md` under Unreleased. [Pick versions](CONTRIBUTING.md#versions) by the table, and do not tag or bump one without the owner.
- Run the [checks](CONTRIBUTING.md#checks) for the parts you changed, including the type checks.
