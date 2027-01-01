# Internship Watcher

This repository finds internship postings and shows them on a website.

- **Pipeline:** `pipeline.py` runs in GitHub Actions, reads company job boards and public internship lists, and writes matching jobs to Supabase (project `mkphndqkihjanumsyrli`).
- **Website:** a Next.js app in `site/` that reads those jobs.
- **Laptop job:** GitHub's servers are blocked by Workday, so a Windows laptop reads the Workday boards and saves the results in Supabase.
- **Alert Worker:** a Cloudflare Worker that starts the pipeline and posts to Discord when something breaks.
- **Job alerts:** a separate workflow for opt-in Discord DMs and phone notifications.

The pipeline is started every 10 minutes on a best-effort basis; runs can be late.

The Discord bot lives in a separate repository, [`avyukthNarra/internship-watcher-discord`](https://github.com/avyukthNarra/internship-watcher-discord). It still handles the legacy Discord channels.

## Where to find what

| Guide | Covers |
| --- | --- |
| This file | How the pipeline works, `config.json`, local runs, checks and branches |
| [`site/README.md`](site/README.md) | Website setup, sign-in, hosting, pay and sponsorship filters |
| [`laptop/README.md`](laptop/README.md) | The Windows laptop that reads Workday |
| [`internship-pinger/README.md`](internship-pinger/README.md) | The alert Worker: what it watches, when it alerts, how to deploy it |
| [`sender/README.md`](sender/README.md) | Discord DM and phone alert setup |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed in each release, with rollout steps |
| [`CLAUDE.md`](CLAUDE.md) | Rules for AI coding sessions in this repository |

## How the pipeline works

Each run:

1. Loads `config.json` and calls `watcher.discover()` to read and filter the company boards and lists.
2. Applies any stored short-link targets, saves new jobs and closings, and refreshes the public feed. Jobs keep the time each one was first seen.
3. Resolves remaining short links, saves the results, and refreshes the public feed again if any job URL changed.
4. Reads the final job counts, saves a source-health summary, and sends it to the alert Worker.
5. The workflow checks eligible new jobs for [pay and sponsorship](site/README.md#pay-and-sponsorship-filters).

| File | Job |
| --- | --- |
| `pipeline.py` | Runs the steps above |
| `watcher.py` | Reads boards and lists, and applies the filters |
| `job_feeds.py` | Board addresses and response checks |
| `job_utils.py` | Job identity, field cleaning and season matching |
| `cleanup.py` | Daily job retention |
| `publish_shortlinks.py`, `shortlinks.py`, `net_safety.py` | Cached URL updates, bounded short-link lookups, and public-address checks |
| `db.py`, `state_db.py` | Jobs, closings and saved state in Supabase |
| `source_health.py` | Source health and the run's exit status |
| `project_config.py` | Checks `config.json` |
| `workday_fetch.py`, `workday_results.py` | The laptop's Workday scan, and the checks on its results |
| `posting_signals.py`, `publish_postings.py` | Publish incremental posting signals and the twice-daily full scan |
| `verify_boards.py`, `discover_boards.py` | Check boards, and find new ones |

### When a job closes

| Source | Closes when |
| --- | --- |
| Company board, read in full | Missing for 24 hours, or changed to something we don't list for that long. If the board comes back empty, or at least 10 jobs and more than half of its open ones go missing at once, 96 hours |
| Workday board, not read in full | The laptop opens the posting and Workday says it is gone |
| SimplifyJobs and vanshb03 (both lists), HackedRico | The list marks it inactive, or it is missing for 24 hours |
| Jobright | Missing for 30 days (`jobright.missing_grace_days`), or for 24 hours if the laptop confirms the page was taken down |
| USAJOBS | The application deadline has passed, or the job is missing for 24 hours. Both require a complete read of every search |

A failed or incomplete read never closes jobs. Closures pause if a SimplifyJobs, vanshb03, HackedRico, or USAJOBS snapshot loses more than half its open jobs. Every Jobright list needs a table header, at least 20 valid rows with no duplicates, and a `TABLE_END` comment after the last row. A Jobright job the laptop finds still live stays open. The new grad lists also need at least half as many distinct rows as the last complete scan before they can close jobs.

### Short links

Both vanshb03 lists post `go.vansh.nyc` links. The pipeline resolves them through the same cache and matches copies within the same job kind. It stops before opening the employer's page.

- **Limits:** 40 requests per run, at least half a second apart, with new requests starting within 60 seconds. Internships get priority within the shared budget. Within each kind, new jobs go first, followed by older unresolved listings in the site's 45-day window.
- **Retries:** a failed redirect is retried after 24 hours. A 429 pauses all lookups for 1 to 24 hours.
- **Storage:** each lookup is stored separately in private `state_parts` under `vansh_shortlinks_by_key`. A run reads only the keys it needs and the shared pause. The pipeline imports the legacy `state_docs` cache on first use and picks up any subsequent writes from an older pipeline. To pick up a changed redirect, clear its cached entry and any legacy copy.
- **Unresolved links:** the job keeps its short link, and duplicates are matched by company, title, location and season instead.

### Download limit

Supabase's free plan allows 5 GB of downloads a month, and the pipeline runs about 4,300 times a month. Data sent to the database doesn't count; data read from it does. So a pipeline step must not read a whole table or a large document every run: compare in the database and return only the rows or counts needed.

The pipeline checks the laptop scan's timestamp in Supabase. When it matches a fresh scan already processed with the current config, Supabase sends only the timestamp. The pipeline reuses that scan's health observations and waits for new Workday data before updating listings or closure timers.

## Setup

```bash
pip install -r requirements.txt
```

`DATABASE_URL` is a secret in the GitHub `production` environment. For a local run, point it at a development database, **never production**:

```bash
python pipeline.py
```

To run the live pipeline by hand, open **Actions → Supabase Job Pipeline → Run workflow** on `main`.

## Configuration

Everything is in `config.json`, and the pipeline checks it before each scan.

### Filters

These filters apply across the internship sources.

- **`include_keywords`, `exclude_keywords`:** whole words in the title. An excluded word always drops the job, so use `title_exclude` for a word that can also appear in a technical title, such as "supply chain".
- **`title_exclude`:** case-insensitive regular expressions. The current patterns spare titles with a technical word, but an unclear title can still be missed. Test a change before merging it.
- **Graduate-only internships** are dropped: titles that name only a master's, PhD or MBA, and SimplifyJobs listings whose degrees leave out bachelor's and associate's. A title that also names a bachelor's stays. SimplifyJobs' degrees are sometimes wrong, but a copy from the company's own board still shows. The site uses the same title rule, and both are tested against `site/src/lib/graduate-titles.json`.
- **`exclude_locations`:** whole words. A location that names a US state or the USA is kept, and so is an empty one.
- **`terms`:** seasons to keep. `keep_unknown_terms` decides what happens to jobs without a season, including SimplifyJobs' `N/A`.
- **`dedup_days`:** must stay at 30, to match the database's feed view.

Existing listings can close under the rules above when a filter excludes them.

### Job retention

The pipeline runs retention at most once a day, when cleanup starts between 09:00 and 12:00 UTC (1 to 4 AM Pacific in winter, 2 to 5 AM in summer). If no run reaches cleanup in that window, retention waits for the next night. Retention logs how many jobs have been closed for at least 14 days. With `delete_old_jobs` set to `true` in `config.json` it also deletes eligible closed jobs, up to 1,000 a day. Job deletion is off by default. `python cleanup.py` prints the count without deleting anything.

Open jobs are never deleted. Closed jobs stay if someone saved, applied to, or was notified about them, or if the candidate filter finds a possible open copy. Recently closed copies can also protect older listings with the same identity. Hidden jobs can be deleted. Hide choices are stored separately and continue to apply after deletion. If a list later adds a new entry for a deleted job, it can appear again until the normal checks close it.

For each deletion batch, the database builds a fresh copy of the public feed, deletes the selected jobs and clears their missing timers, then rebuilds the feed. It rolls back the batch if any feed row appears, disappears, or changes. The pipeline publishes the snapshot and change log through its regular refresh. Cleanup tries smaller batches after a rollback and changes the job order each day. With deletion enabled, cleanup has a 20-second budget to allow two builds per batch. It logs how many batches it rolled back and the measured lock window for saves. Each save-lock window has a 3-second SQL budget plus transaction cleanup. PostgreSQL ends a deletion transaction if the connection sits idle for 3 seconds.

### Company boards

Each entry in `companies` has a `name`, an `ats` and a `board`. Check a new board with `verify_boards.py` before adding it, because a wrong name can fail quietly.

**Oracle** entries use `"ats": "oracle"` and `"board": "HOST/SITE"`, with an `.oraclecloud.com` host. Each scan makes up to three keyword requests for internships and co-ops. Failed or incomplete searches cannot close jobs by absence.

**Workday** entries use `tenant`, `site` and `host` (such as `wd5`) instead of `board`:

- Workday returns 20 results per page, sorted by relevance. `max_pages` (1 to 20) sets how many pages to read for each search; the laptop's default is 5.
- `workday_facets` filters by Workday's own IDs, such as the intern job type. `workday_searches` runs up to five searches and combines them. Use one or the other.
- If Workday retires a filter ID, that search fails and the laptop log says so. The board only counts as down, which raises an alert, when all its searches fail.

**`"top": false`** marks a broad employer. It is left out of the default top companies, which signed-out visitors see on the site, and only titles that match a role word are kept. The role words are the `roles` lists in `alert_channels`, which is named after the old Discord channels. Its other options are checked but do nothing here. Each entry still needs a `name`, a `webhook_env` that starts with `DISCORD_WEBHOOK_`, and at least one of `roles`, `companies`, `locations`, `terms` or `categories`.

The pipeline uses the same role words when deciding whether a live check can keep a listing from a non-top Workday board open. The Discord bot runs from its own repository.

Postman has no direct board. Its jobs come through the lists below.

### Lists

- **SimplifyJobs (`simplify`):** keeps the companies in `company_keywords`, plus every job in `include_categories`. `category_exclude` and `category_roles` narrow only those category jobs, by title word. Longer names such as "Software Engineering" count as their usual category. A name the pipeline doesn't know keeps jobs whose title matches a role word, and is printed in the log so it can be added to `SIMPLIFY_CATEGORY_NAMES`.
- **vanshb03 and Jobright:** keep every listing that passes the filters. Jobright reads the repositories in `repos`.
- **HackedRico (`hackedrico`):** the internships in [HackedRico/2027-cyber-jobs](https://github.com/HackedRico/2027-cyber-jobs), a cybersecurity list (MIT). It has no season field, so a season comes from the title. Its closed rows usually have no link, so those jobs close after 24 hours of absence.
- **USAJOBS (`usajobs`):** searches for `intern`, `internship` and `student trainee` once an hour. It keeps internships whose titles match the role words for broad boards or whose trainee series is IT (2299), engineering and architecture (0899), or mathematics and statistics (1599). It skips high school programs and office automation, which is clerical work, and infers seasons from titles. It reads up to two 500-result pages per search. The source is enabled by default and runs only when both `USAJOBS_API_KEY` and `USAJOBS_EMAIL` are set in the environment. Set them as secrets in the GitHub `production` environment for scheduled runs.

`max_age_days` limits how old a new listing can be on SimplifyJobs, vanshb03, HackedRico, and Jobright. A job we already know can reopen at any age.

### New grad jobs

The `new_grad` block defaults to `{"enabled": false, "max_age_days": 14}`, and `config.json` turns it on. When enabled, the pipeline reads the SimplifyJobs New-Grad-Positions and vanshb03 New-Grad-2027 lists. It also checks the Greenhouse, Lever and Ashby responses it already downloads for titles such as “new graduate,” “early career,” “entry level” or “class of 2027.”

New grad jobs use the shared title and location exclusions and skip internship, co-op, senior, staff, principal, lead, manager, director, mid-level, PhD and MBA titles, and levels above 1 such as “Engineer 2” unless the title also names level 1. Associate product manager roles stay. SimplifyJobs keeps Hardware, Quant, Software, AI/ML/Data and Product listings whose listed degrees include a bachelor's degree. Listings with no degree specified can qualify.

A first sighting needs a posting date within `new_grad.max_age_days`. Some boards omit a posting date, so their undated jobs qualify only if the pipeline already knows that listing ID. A known listing can stay open or reopen at any age. New grad jobs have their own closure checkpoints and never qualify for job alerts. The public feed shows the internship when both kinds share a posting identity.

### Finding new boards

`discover_boards.py` tries likely Greenhouse, Lever and Ashby names for a list of companies (`--names file.txt`) or for hiring Y Combinator companies (`--yc --min-team 10`). It prints boards with matching internships and never edits `config.json`. A board under `[NAME DIFFERS - check]` may belong to another company.

```bash
python verify_boards.py                              # every configured board
python verify_boards.py --company Wayve              # one configured company
python verify_boards.py --candidate ashby wayve      # a new board
python verify_boards.py --candidate oracle edbz.fa.us2.oraclecloud.com/CX
python verify_boards.py --candidate workday nvidia/NVIDIAExternalCareerSite/wd5
```

It tries every configured Workday search, prints errors, and exits nonzero if any board fails.

## Checks

```bash
pip install -r requirements-dev.txt
python3 -m unittest discover -s tests -v
node --test internship-pinger/worker.test.js
scripts/db_test.sh
ruff check .
pyright
gitleaks git --redact --no-banner --verbose .
```

- `scripts/db_test.sh` starts a temporary local PostgreSQL 17, the version CI uses, applies the migrations and access rules, and runs the Python tests with the database ones included. Install PostgreSQL 17 first.
- `pyright` checks types. Like `ruff`, it must pass with no errors.
- `pre-commit install` runs `ruff` and `gitleaks` on staged files. `brew install gitleaks` installs it on a Mac.
- Website checks are in [`site/README.md`](site/README.md).

## Branches

- `main` is production, and Vercel deploys the website from it. `dev` holds finished work for the next release. Releases are `dev` → `main` PRs. Both are protected: review, code-owner review and the `test` check.
- Each developer has a branch below `dev`: `sai-dev` (Sai) and `avy-dev` (Avy). Feature branches come off a developer's branch and merge back into it, never straight into `dev` or `main`.
- After a release, GitHub shows `dev` as behind `main` by the release's merge commit. No code is missing.
- Planning docs (`sai_docs/`, `avy_docs/`) stay on each developer's machine. `.gitignore` keeps every top-level `*_docs/` folder untracked. Don't force-add them or link to them from tracked docs.

## Troubleshooting

- **A board returns 404:** its name probably changed. Check the new one with `verify_boards.py` before editing `config.json`.
- **No new Workday jobs:** see [`laptop/README.md`](laptop/README.md#troubleshooting).
- **A run failed:** a run fails on a database error, when it can't send its health summary, or when more than five sources (or at least 10% of them) have been down for 5 hours. The alert Worker reports single sources. Errors during the short-link pass leave the jobs, closings and first feed refresh published and still let the pipeline send health.
- **Rolling back past batch 4 (#102):** older code can't read the compressed source health, so it forgets how long each source has been failing or empty. No jobs are lost, but alerts for sources that are already broken start their 5-hour wait again, and a board that is already empty may not alert until it lists jobs again. After a rollback, read the `Sources:` line and the `FAILED:` lines in the next run's log and check those sources by hand.
