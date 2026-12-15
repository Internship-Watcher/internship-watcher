# To-do (updated Dec 14, 2026, 9:00 PM PT)

Start here. Older docs are in `archive/`. Audit reports from Dec 14 are in `audit-2026-12-14/`. Branch model: feature → `sai-dev` → promote (strip `sai_docs`, **squash-merge**) → `dev` → `main`.

## New findings (Dec 14, 7:40 PM deep check)

| # | Finding | Urgency | Action |
|---|---|---|---|
| A | **Website postings refresh has never run on GitHub.** The `posting_snapshot` is 34h old (published by hand Dec 13); it expires at 48h (~2 PM PT Dec 15), then pay/sponsorship filters turn off on the site. The 03:23 UTC schedule didn't fire. | **High** | ~~Run on `main`~~ done Dec 15 03:59 UTC (success). Still: add `postings.yml` to the Worker `TARGETS` so it's dispatched like the pipeline (GitHub cron is unreliable). |
| B | **Dependabot alerts and secret scanning are off** on the public repo (both free). | Medium | Settings → Code security → enable Dependabot alerts + Secret scanning + Push protection. |
| C | 2 ghost queued runs from Dec 7 still listed (can't be deleted; #34 ignores them). | Low | Optional: GitHub Support ticket. |
| D | ~~`sai-dev` behind~~ synced with `main` Dec 14 night; `status-page` (107) and `vansh-dedup` (103, 2 uncommitted files) are far behind. | Before next work | Sync `sai-dev` from `dev` (check `sai_docs` count stays 33); rebase/merge `dev` into the feature branches before resuming them. |
| E | Avy's merged branch `cleanup/remove-notion` still on GitHub. | Low | Avy deletes it. |
| F | Jobright jobs never close (2,450 open and growing) because its feed is a rolling window. | Low/medium | Later: close Jobright jobs older than N days, or once they leave the window for long enough. |

## Done tonight on `sai-dev` (local, not pushed; needs a `dev` PR with `sai_docs` stripped)

- Duplicates: vansh shortlinks resolved to real URLs (Freehand astra). Live: 319 duplicate sets now merge exactly (fuzzy missed 179). New migration `20261214000500_vansh_feed_dedup.sql`; the view was 13–27s at 3x prod rows, fixed to ~0.2s.
- Company boards: 24h + second-snapshot rule before closing (#36 follow-up done).
- Jobright: closes after 14 days absent (`jobright.missing_grace_days`); 2,293 of 2,452 open rows are out of the feed; first run only starts timers (F done).
- Worker: public `GET /status.json`, `postings.yml` dispatched every 12h, "Resolved: … recovered" wording. Needs a Worker redeploy; a dashboard `TARGETS` override must include postings.yml (A, #3 done in code).
- `top: false` wins over Simplify keywords (Rockwell, Motorola, Sierra Nevada, Nissan Global); job matching kept exact so Sierra/General Dynamics etc. aren't caught.
- Site: watch 429 backoff, invalid first-seen guard (#37 follow-up). Saved-jobs check: fixed by #29 for same-identity copies; shortlink gap closed by the dedup.
- `laptop/README.md` rewritten for the Supabase path.
- `status-page` branch synced with `sai-dev` (still the INTRN-theme version; not yet reworked to the friend's stats-page style).
- Tests: 247 Python (all, with local Postgres), 48 Worker, 9 status-page.

## Open now

| # | What | Who | Notes |
|---|---|---|---|
| 1 | **healthchecks.io Worker check**: add `HEALTHCHECK_URL` secret to the Worker, confirm the check turns green | Sai | Check created; both emails assigned (2 of 2). |
| 2 | **Redeploy the Worker** from `main` so #45's compact alerts take effect | Avy | Code is on main; Cloudflare doesn't auto-deploy. Also put `TARGETS` in `internship-pinger/wrangler.toml` `[vars]` (or `keep_vars`) so a deploy doesn't wipe the dashboard value. |
| 3 | All-clear works (confirmed by Sai). Polish alert text: reword "All clear: …: failure — link" to "Resolved: … recovered" | Sai (after limits reset) | Worker redeploy also brings #45 compact format. Consider Cloudflare auto-deploy from `main` (Settings → Build, root `internship-pinger`). |
| 4 | Rotate the Discord bot token (lived in two repos) | Avy | Skip if the new DM bot replaces it soon. |

## Follow-ups from merged PRs

| From | Follow-up |
|---|---|
| #36 | Spot-check a few closed feed jobs after 24h (open SimplifyJobs went 1,215 → 969, vanshb03 722 → 623). |
| #34 / status page | The Worker has no public `GET /status.json` yet; the status page needs it (contract in `status-page/README.md` on branch `status-page`). |
| #35 | Nothing to do; watch the laptop log for "detail checks: N removed" when a job drops off a capped board. |
| Board audit | Empty but valid boards (Deel, OpenEvidence, Shield AI, Spotify): re-check in a few weeks. |

## Projects (next)

Start order suggestion: company-boards 24h closing rule (Sonnet), then duplicates (astra), then Vercel.


| # | Project | Who | Notes |
|---|---|---|---|
| 1 | **Duplicates across sources** (vansh shortlinks) | Freehand + astra | Paused on branch `vansh-dedup` (main work committed; uses `net_safety.py`). Resume Freehand session `20261214-144132-d5942a` after the ChatGPT limit resets (7:40 PM PT). |
| 2 | **Vercel deploy** | Sai | Checklist: `15-vercel-deploy.md`. Run "Refresh website postings" once first (never run on GitHub yet). |
| 3 | **Status page** | Sonnet | Branch `status-page` (site theme). Keep, or rework to the Operations style (health strip + jobs table)? Needs `/status.json` (above). |
| 4 | **Site analytics** | — | Vercel Analytics (one click once on Vercel) or a friend's Umami. |
| 5 | **Frontend design work** | Sai decides scope | |
| 6 | **Discord** | with Avy | Plan: `14-discord-bot-plan.md`. Reset the server (`#general`, `#announcements`, private `#alerts` already exists), stop legacy channel posting, then a per-user DM bot driven by site preferences. Before DMs: seed backlogs by `date_posted` so users aren't flooded. |

## Still open from the Nov 29 handoff

- Remove the old deploy key "internship-watcher bot (watch.yml)" from `internship-watcher-state` (Avy).
- Scope `GH_PAT` to Actions only with an expiry once the bot repo is in the org.
- `first_seen` is the earliest sighting anywhere, so a job a feed listed >45 days ago stays outside the default window when a board picks it up.
- Source filter (Simplify, Jobright) misses postings that also exist on a direct board.

## Waiting on Avy (from the emails)

- Hosting: Vercel, managed by Sai? (prepared)
- Dependabot alerts on? (Dependabot PRs are arriving, e.g. #31)
- Write access on `internship-watcher-discord`, or move it into the org.
- Probe workflows: keep disabled or remove?
- `avy-dev`: remove the old `sai_docs/` and `web/` copies when syncing with `dev`; delete his merged branches (`frontend-redesign`, `handoff-2026-11-29`, `pinger-multi-repo`, `dependabot/pip/requests-2.34.2`).

## Housekeeping

- Move the repo out of `~/Desktop` (iCloud makes `* 2` duplicate files; it broke a git fetch once and added duplicate docs once).
- Tailscale on the Mac signed itself out once; keep it connected for laptop access.

## Done Dec 14–15

- PR #48 (stricter planning guard) + release #49 merged via temporary admin bypass (removed after; tell Avy).
- PR wave merged: #29 (site redesign), #30, #31, #32, #33, #34 (alerts + heartbeat + ghost-run fix), #35 (Workday), #36 (feed close + 24h rule), #37 (site hardening), #38 (Retry-After), #39–#42 (docs out of main, guard, branch model, legacy cleanup), #44 (retire Notion), #45 (compact alerts). Releases #43, #46, #47 to `main`.
- Worker: `TARGETS` fixed, new `GH_PAT` (dispatches back since 00:30 UTC), health handoff live, `#alerts` webhook live; first real alerts arrived 5:20 PM.
- Supabase DB password rotated (Avy, 01:07 UTC); all 7 legacy secrets deleted.
- Branch model: `dev` created and protected; `sai` → `sai-dev`; planning-docs guard required on `dev`/`main`; Avy's docs in `avy_docs/` on `avy-dev`.
- Workday laptop: repointed to the org repo; runs on the new #35 code.
- Board audit: no dead boards.
- Cleanup: 10 merged branches deleted, finished Panes/worktrees archived.
