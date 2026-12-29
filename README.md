# Internship Job Pipeline

This repository runs `pipeline.py` from GitHub Actions every 10 minutes on a best-effort schedule; GitHub may delay scheduled runs. The pipeline discovers matching jobs and writes them to Supabase project `mkphndqkihjanumsyrli`. Its `DATABASE_URL` is stored as a secret in the GitHub `production` environment.

The Discord bot lives in the separate legacy repository, [`avyukthNarra/internship-watcher-discord`](https://github.com/avyukthNarra/internship-watcher-discord). This repository's pipeline does not send Discord or email notifications.

## Pipeline architecture

Each run:

1. Loads `config.json` and calls `watcher.discover()` to fetch and filter configured ATS boards and aggregate feeds.
2. Synchronizes `companies[].name` and `simplify.company_keywords` to `default_top_companies`.
3. Upserts discovered postings into Supabase `jobs`, preserving `first_seen` and identifying newly inserted IDs.
4. Closes jobs missing from direct boards that were fetched successfully and saves a compact source-health summary.

The Python modules have separate responsibilities:

| Module | Responsibility |
| --- | --- |
| `pipeline.py` | Run discovery, database synchronization, and health reporting |
| `db.py` | Upsert jobs, close missing jobs, and sync default top companies |
| `state_db.py` | Store the compact pipeline health summary |
| `watcher.py` | Board and feed discovery and filters |
| `job_feeds.py` | Shared board endpoints and feed validation |
| `project_config.py` | Validate configuration and resolve defaults |
| `source_health.py` | Calculate scan health and choose the run's exit status |
| `job_utils.py` | Job identities, field cleaning, and season matching |

**Download limit:** Supabase's free plan allows 5 GB of downloads a month, and the pipeline runs about 4,300 times a month. Data sent to the database doesn't count; data read from it does. So a pipeline step must not read a whole table or a large document every run: compare in the database and return only the rows or counts needed.

The workflow is `.github/workflows/pipeline.yml`. To run it manually, use the Actions tab's workflow dispatch button. For a local run, install dependencies and set `DATABASE_URL` to a development database before running `python pipeline.py`.

## Setup

Install dependencies with:

```bash
pip install -r requirements.txt
```

## Configuration

`config.json` contains the `companies` entries plus explicit defaults for `terms`, `keep_unknown_terms`, and `dedup_days` (30, which must match the 30-day window in the database's feed view). It also contains the SimplifyJobs and Jobright feed settings. Add a board only after verifying its slug with `verify_boards.py`; unsupported or stale slugs can return 404. The configured `exclude_locations` list uses word-boundary matching and keeps locations that clearly contain a US state or USA. Empty or unknown locations are retained.

Workday boards can set `max_pages` from 1 to 20 on direct and laptop fetches. Set `workday_facets` to filter by facet ID and value IDs, or set `workday_searches` to up to five searches with search text and optional facets per search; do not set both options on one board. The collector combines search results by job path and applies the page cap to each search.

To find boards you don't track yet, `discover_boards.py` tries likely Greenhouse, Lever, and Ashby slugs for a list of company names (`--names file.txt`) or for the open Y Combinator list of companies that are hiring (`--yc --min-team 10`). It prints boards with matching internship postings for you to review and never edits `config.json`; verify each pick with `verify_boards.py --candidate ATS BOARD` before adding it. A board listed under `[NAME DIFFERS - check]` may belong to a different company with a similar name.

Jobright can close a missing listing after `jobright.missing_grace_days` (positive integer, default 30) of absence across complete snapshots. A fresh laptop check that confirms the listing is live defers this closure, and a check that confirms removal can close it after one day of absence. Every configured repository must yield at least 100 distinct parseable rows; failed, empty, malformed, or smaller snapshots do not advance closure. Reappearance resets the timer.

Wayve is fetched directly from its Ashby board. Postman is not configured as a direct board; it is included in the SimplifyJobs company filter and can also arrive through Jobright. Its jobs appear only when those feeds list them within the configured age window.

### Role words for broad employers

`alert_channels` is named after the old Discord channels, but the pipeline still uses it: a company board marked `"top": false` keeps only titles that match a `roles` word from any entry. The other options are validated but have no effect here. Each entry needs a `name`, a `webhook_env` that starts with `DISCORD_WEBHOOK_`, and at least one of `roles`, `companies`, `locations`, `terms`, or `categories`.

`simplify.category_exclude` (a map of category to keywords) drops category-only pulls whose title contains an unwanted word, for example `"Hardware": ["materials", "technician"]`, and `simplify.category_roles` does the reverse, keeping only titles that contain one of the listed words. Both apply only to postings pulled because of their category, never to companies you track, and are matched as whole words.

A SimplifyJobs term of `N/A` (and `TBD`, `unknown`, `none`) is treated as an unknown season, so `keep_unknown_terms` decides whether those postings are kept. Previously `N/A` was mistaken for a season that never matched, which silently hid those postings.

`title_exclude` is an optional list of case-insensitive Python regular expressions applied to job titles from every source. A matching title is excluded from collection and treated as absent for closure, while feed completeness and retention safeguards still use raw sightings. Existing matches close under each source's usual rules: 24-hour confirmation for supported feeds and company boards, Jobright's configured grace period, and laptop detail checks for capped Workday boards. The supplied patterns protect titles containing technical signals, but ambiguous titles can still be missed or excluded; review patterns before changing them.

`simplify.include_categories` pulls every SimplifyJobs posting in those categories regardless of company, still subject to the title, location, and season filters.

## Local run

Set `DATABASE_URL` to a development database, never production:

```bash
python pipeline.py
```

### Database tests

Run `scripts/db_test.sh` to start a temporary local PostgreSQL instance, apply the schema and RLS checks, and run the database tests. Install PostgreSQL 18 and the project dependencies first.

### Checks

Install the pinned dev tools and run the same deterministic checks as CI's `lint` job:

```bash
pip install -r requirements-dev.txt
ruff check .
pyright
gitleaks git --redact --no-banner --verbose .
```

To run `ruff` and `gitleaks` automatically on staged files, install the pre-commit hooks with `pre-commit install`. (`pyright` currently reports existing issues and is advisory in CI.) `gitleaks` can also be installed via `brew install gitleaks`; use `gitleaks dir --redact --no-banner --verbose .` to scan only the working tree.

Check the boards in the actual configuration, a selected company, or a new candidate:

```bash
python verify_boards.py
python verify_boards.py --company Wayve
python verify_boards.py --candidate ashby wayve
python verify_boards.py --candidate workday nvidia/NVIDIAExternalCareerSite/wd5
```

The verifier uses the same endpoints and feed-shape checks as the watcher, reports HTTP/schema errors, and exits nonzero if any board fails. It does not write anything. Feed options are validated before each pipeline scan.

Run the tests with `python3 -m unittest discover -s tests -v` and `node --test internship-pinger/worker.test.js`. The pipeline workflow does not upload private state artifacts; jobs and the compact health summary are stored in Supabase. Do not assume the scheduled workflow runs exactly every ten minutes.

## Branches

- `main` is production; Vercel deploys from it. `dev` holds finished work waiting for the next release; releases are `dev` → `main` PRs. Both are protected (review, code-owner review, `test` check).
- Each developer has a dev branch below `dev`: `sai-dev` (Sai) and `avy-dev` (Avy). Feature branches come off a developer's dev branch and merge back into it, never straight into `dev` or `main`.
- Planning and research docs (`sai_docs/`, `avy_docs/`) stay on each developer's machine. `.gitignore` keeps every top-level `*_docs/` folder untracked; don't force-add them, and don't link to them from tracked docs.

## Troubleshooting

- A 404 for a board usually means its ATS slug changed. Verify it before editing `config.json`.

Workday company entries use `ats: "workday"` with `tenant`, `site`, and `host` (for example `wd5`). The verifier accepts `--candidate workday TENANT/SITE/HOST` and `--company NAME`. Workday searches for `intern` and is relevance-capped at the first 100 search results per tenant; enabled aggregate feeds provide backup coverage. Relative posting dates are approximate and may be unavailable.
