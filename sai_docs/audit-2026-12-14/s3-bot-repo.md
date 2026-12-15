# S3: Legacy Discord bot repo audit (avyukthNarra/internship-watcher-discord)

Read-only audit, 2026-12-14. Repo head: `b7b2b30` (PR #5, 2026-11-30). Evidence is from the shallow clone plus `gh` read calls (runs, issues, state repo contents). No secret values were read or printed.

## Action items for Sai

1. **Remove Chroma from the bot's `config.json`** (`ashby`/`trychroma`, an entry in `companies`). It has returned HTTP 404 since 2026-12-01 (last success 2026-12-01 07:00 UTC, "404 for 321.5h" in the latest run log). Issue #6 "Source down: Chroma" is open. The main repo already dropped it, so this is the only company entry that differs between the two configs. Also close issue #6 afterward.
2. **Decide the bot's future before any more config alignment.** It still independently scrapes the same ~313 boards plus the three feeds every 10 minutes, which duplicates `pipeline.py`. Options: (a) keep it as a thin Discord sender only; (b) retire it and post to Discord from the main pipeline's Supabase data; (c) keep as is and sync config by hand. If (a) or (b) is not planned, adopt a single rule: any config change goes to both repos in the same session (see section 1).
3. **Discord volume.** The knobs that already exist in the bot's `config.json`: `keep_unknown_terms` (currently true, so season-less posts go through), `max_discord_per_run` (50), top-level `terms`, the `simplify` category filters, and `profiles`/`alert_channels`. Choices:
   - Set `keep_unknown_terms` to false (cuts the 51% with no season; risk is losing real postings whose season is just unlabelled).
   - Route season-less posts to a separate quiet webhook instead of dropping them (needs code, because routing is by role/profile only, `watcher.py:696-718`).
   - Lower `max_discord_per_run` to throttle bursts (undelivered jobs stay queued, they are not lost).
4. **The per-channel webhooks look unset.** The latest run log shows `PERSONAL_WEBHOOKS_JSON:` blank. `alert_channels` in `config.json` points at `DISCORD_WEBHOOK_SWE/DATA/RESEARCH/ML/EMBEDDED/HARDWARE/QUANT/PRODUCT`. Those variables only come from `PERSONAL_WEBHOOKS_JSON` (`project_config.py:122`; `watch.yml` passes no other webhook secrets). If it is really empty, none of those channel routes fire, and only `DISCORD_WEBHOOK_URL` (and `_TOP`) posts. Please confirm in the repo's `production` environment (I could not list secrets, see section 2). Either populate the JSON or delete the dead `alert_channels` so nobody assumes they work.
5. **Notion looks disabled.** `NOTION_TOKEN` is blank in the run log while `NOTION_PARENT_PAGE_ID` is set. Delivery to Notion requires both (`watcher.py:706`). Confirm whether Notion is intentionally off; if so, the pin/applied tracker and `notion_state.json` are idle.
6. **Workday on the bot is dead weight.** 29 Workday boards are configured; every run logs 29 "skipped (Workday blocked)" lines (Cloudflare 429). Remove them from the bot config or accept that the laptop/Supabase path in the main repo is the only Workday source. This is separate from Part B.
7. **Pinger version check.** The bot repo carries an older single-target copy of `internship-pinger/` (`DEFAULT_REPO = internship-watcher-discord`, no `TARGETS`). The main repo's version supports multi-target dispatch. Confirm which one is deployed on Cloudflare; the bot's watch runs are firing 10-minute cadence (see section 2), so at least the dispatching works. Delete the bot-repo copy to avoid drift.
8. **Refresh stale docs in the bot repo.** `CLAUDE.md` says "The workflow always uploads state artifacts with seven-day retention", but `watch.yml` no longer does (state goes to the private `internship-watcher-state` repo). The workflow comment also references `sai_docs/07`, which does not exist in this repo.
9. Source Doctor is gated by `SOURCE_DOCTOR_ENABLED`; leave it off while `main` is unprotected (it has write access and reads untrusted pages). I could not read the variable's value.

## 1. How the bot gets jobs and config drift

**Independent scraping; no Supabase.** The bot does not read Supabase or pipeline output. Grep finds no `supabase`/`DATABASE_URL`/`psycopg`, and `requirements.txt` is only `requests==2.34.2`. `watcher.py` fetches Greenhouse/Lever/Ashby/Workday boards plus SimplifyJobs, vanshb03 and Jobright directly (Workday: `watcher.py:97-100, 255-292`). The log reads "Checking 313 company boards..." then "Sources: 287 OK, 1 failed; 29 skipped". So it duplicates all of the main pipeline's fetch work and runs the same filtering and dedup logic (copied modules: `job_feeds.py`, `job_utils.py`, `project_config.py`, `source_health.py`).

**Config comparison** (bot `config.json` vs `worktrees/frontend-sai/config.json`):

| Item | Bot | Main |
|---|---|---|
| Companies | 311 | 310 |
| Only in bot | Chroma (`ashby:trychroma`, dead) | none |
| Only in main | none | none |
| Shared company entries | identical (no per-entry diffs) | |
| xAI, Cursor | not a company entry in either | not a company entry in either |
| `include_keywords`, `exclude_keywords`, `exclude_locations`, `alert_channels`, `terms`, `keep_unknown_terms`, `dedup_days`, `max_discord_per_run`, `follow_up_days`, `site_export_days`, `vanshb03`, `jobright`, `profiles` | identical | identical |
| `simplify.company_keywords` | lacks `Anysphere`, `Chroma` | has `Anysphere`, `Chroma` (added after `xai`) |
| `workday_source` key | absent | present (laptop) |

So drift is small: one dead company, two feed keywords (Cursor's maker Anysphere, and Chroma, are matched in the aggregate feeds only on main), and the Workday mode. Note main's `Chroma` keyword remains in `company_keywords` even though its board entry is gone, which is probably intended (feed coverage).

## 2. State, permissions, secrets, alerts

**State is not committed to the bot repo.** `watch.yml:21-33,69-88` checks out the private repo `avyukthNarra/internship-watcher-state` (deploy key `STATE_DEPLOY_KEY`), copies five files into place, and after the run commits and pushes them back to its `main` (3 push attempts with rebase), including a `snapshot/` generation. The bot repo itself never receives state commits (and `.gitignore` excludes the files).

**Growth** (state repo contents on 2026-12-14): `delivery_state.json` 3.4 MB, `seen.json` 1.5 MB, `message_map.json` 104 KB, `health.json` 41 KB, `notion_state.json` 10 KB. The repo has roughly 2,100 commits (one per run that changes state), and its GitHub-reported size is about 24 MB. `delivery_state.json` holds `known_ids` (31,742 entries), `identities` (14,355) and `fingerprints` (5,131); `known_ids` and `identities` are unbounded, only fingerprints expire (`dedup_days` 30). Growth is slow but monotonic; clone and push time will rise. `pending` and `dead` are empty (0), so nothing is stuck.

**Run health.** Of the last 200 `watch.yml` runs: 200 success, 0 failures; 198 were `workflow_dispatch` (the pinger) and only 2 were `schedule`, so the Cloudflare Worker is doing the real scheduling. Runs take 35-90 s.

**Workflow permissions** (`watch.yml:6-9`): `contents: read`, `issues: write`, `actions: write`; `environment: production`; concurrency group `watcher`, `cancel-in-progress: false`; 30-minute timeout. Source Doctor (`source-doctor.yml`) has `contents/pull-requests/issues: write`, is gated by `vars.SOURCE_DOCTOR_ENABLED`, and runs Claude with `Bash(curl/python/git/gh pr/gh issue)`.

**Secret names referenced in `watch.yml`** (names only): `STATE_DEPLOY_KEY`, `DISCORD_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL_TOP`, `DISCORD_BOT_TOKEN`, `APPLIED_CHANNEL_ID`, `NOTION_TOKEN`, `NOTION_PARENT_PAGE_ID`, `SMTP_USER`, `SMTP_PASS`, `ALERT_EMAIL`, `PERSONAL_WEBHOOKS_JSON`; `source-doctor.yml` adds `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`. `gh secret list` is not permitted for this account (HTTP 403, needs admin), so I could not list which exist. From the run log env block (blank vs masked `***`): present: `DISCORD_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL_TOP`, `DISCORD_BOT_TOKEN`, `APPLIED_CHANNEL_ID`, `NOTION_PARENT_PAGE_ID`. Blank/absent: `NOTION_TOKEN`, `SMTP_USER`, `SMTP_PASS`, `ALERT_EMAIL`, `PERSONAL_WEBHOOKS_JSON`. The `DISCORD_WEBHOOK_SWE/DATA/RESEARCH/ML/EMBEDDED/HARDWARE/QUANT/PRODUCT` names live only inside `PERSONAL_WEBHOOKS_JSON`, so their existence cannot be seen from outside.

**Failure alerts.** Layered but weak:
- The Worker alerts on failed or stale `watch.yml` runs (hourly warnings) per `internship-pinger`; the bot copy of the Worker only knows about its own repo.
- A source down 5 h or more opens a `source-down` GitHub issue (`watcher.py:825-844`), but it does not fail the run. Only more than 5 stale sources, 10% broad outage, pending deliveries or sync errors do (`source_health.py:3-5`). So a single dead board, or all 29 Workday boards (which are flagged "skipped", not failed), never turns a run red.
- Email alerts need SMTP secrets, which are blank, so effectively none.

## 3. Broken or risky

- **Chroma 404** for 13+ days: `config.json` company entry; log line "[warn] https://api.ashbyhq.com/posting-api/job-board/trychroma -> HTTP 404"; open issue #6; earlier Workday source-down issues #1-#4 (Salesforce, Boston Dynamics) were auto-closed. Because Source Doctor is off, nobody fixes it.
- **29 Workday boards skipped every run** (`watcher.py:97-100`): not an error, but it means Workday-only postings reach Discord only if the feeds carry them. NVIDIA logs "skipped (HTTP 429)". Hidden coverage gap, no alert.
- **Alert-channel and Notion routes probably inactive** (see action items 4-5): the config advertises per-role channels that likely deliver nothing. `NOTION_PARENT_PAGE_ID` is set without `NOTION_TOKEN`.
- **No exactly-once**: documented honestly (`README.md:17,191`, `CLAUDE.md:25`); a timed-out webhook that Discord accepted can repost. Delivery uses a checkpointed queue with a `dead` list; currently empty.
- **Volume**: `keep_unknown_terms: true` plus the broad `exclude`-only location filter; `max_discord_per_run` is 50 per run every 10 minutes, so worst case is ~300 messages/hour, throttled only by the queue.
- **Unbounded state files** (section 2) and a state-repo commit per run; no pruning of `known_ids`/`identities`.
- **Public repo, secret exposure surface**: the repo is public and state is private (good); `todo.md`/`findings.md` (57 KB) in the public repo describe production risks (SAFE-01..04, e.g. SMTP TLS verification, Applied-link fetching) in detail. No secret values seen in tracked files; I did not run a full secrets scan.
- **Pinger copy drift** (`internship-pinger/worker.js`: single-target `DEFAULT_REPO`, no stale thresholds) versus the main repo's multi-target version.

## 4. Decisions summary

Needs a decision: bot future (thin sender, retire, or keep), Discord volume approach (`keep_unknown_terms`, quiet channel, per-run cap), whether Notion and alert channels should be on. Mechanical fixes once decided: delete Chroma entry and close issue #6, drop or document the Workday boards, refresh `CLAUDE.md` and remove the stale pinger copy.
