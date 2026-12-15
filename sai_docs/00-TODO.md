# To-do (updated Dec 15, 2026, ~5:40 PM PT)

Start here. Older docs are in `archive/`. Audit reports from Dec 14 are in `audit-2026-12-14/`. Branch model: feature → `sai-dev` → promote (strip `sai_docs`, **squash-merge**) → `dev` → `main`.

## Open now

| # | What | Who | Notes |
|---|---|---|---|
| 1 | **healthchecks.io Worker check**: add `HEALTHCHECK_URL` secret to the Worker, confirm the check turns green | Sai | Check created; both emails assigned (2 of 2). |
| 2 | **Redeploy the Worker** from `main` so #45's compact alerts take effect | Avy | Code is on main; Cloudflare doesn't auto-deploy. Also put `TARGETS` in `internship-pinger/wrangler.toml` `[vars]` (or `keep_vars`) so a deploy doesn't wipe the dashboard value. |
| 3 | **No all-clear arrived** after the Dec 15 01:20 UTC alerts. `main`'s code sends it at 01:30 (replayed locally), so the deployed Worker is older than main or its delivery is stuck. Turn on Worker Logs (Settings → Observability), check Deployments date, **redeploy from main** | Sai/Avy | Redeploy also brings #45's compact format. Reword the all-clear text later ("All clear: …: failure — link" reads oddly). |
| 4 | Rotate the Discord bot token (lived in two repos) | Avy | Skip if the new DM bot replaces it soon. |

## Follow-ups from merged PRs

| From | Follow-up |
|---|---|
| #36 | **Company boards** (Greenhouse/Lever/Ashby, `db.close_missing_jobs`) still close a job the first time one scan misses it. Apply the same 24h + second-snapshot rule. Asked Avy; Sai does it if he doesn't. |
| #36 | Spot-check a few closed feed jobs after 24h (open SimplifyJobs went 1,215 → 969, vanshb03 722 → 623). |
| #37 | Small: watch client has no special handling for a 429; invalid-date guard in `job-details.tsx` (c1 audit) skipped. |
| #34 / status page | The Worker has no public `GET /status.json` yet; the status page needs it (contract in `status-page/README.md` on branch `status-page`). |
| #35 | Nothing to do; watch the laptop log for "detail checks: N removed" when a job drops off a capped board. |
| Board audit | Empty but valid boards (Deel, OpenEvidence, Shield AI, Spotify): re-check in a few weeks. |

## Projects (next)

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
- Saved jobs: a job saved from a feed copy can look unsaved once a board copy appears. Check whether #29 fixed this.
- `first_seen` is the earliest sighting anywhere, so a job a feed listed >45 days ago stays outside the default window when a board picks it up.
- Source filter (Simplify, Jobright) misses postings that also exist on a direct board.
- Top routing: `"top": false` companies matching `simplify.company_keywords` (Rockwell Automation, Sierra Nevada, Motorola Solutions) still route to the top list.
- `laptop/README.md` still opens with the old git-results setup; rewrite around the Supabase path.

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

- PR wave merged: #29 (site redesign), #30, #31, #32, #33, #34 (alerts + heartbeat + ghost-run fix), #35 (Workday), #36 (feed close + 24h rule), #37 (site hardening), #38 (Retry-After), #39–#42 (docs out of main, guard, branch model, legacy cleanup), #44 (retire Notion), #45 (compact alerts). Releases #43, #46, #47 to `main`.
- Worker: `TARGETS` fixed, new `GH_PAT` (dispatches back since 00:30 UTC), health handoff live, `#alerts` webhook live; first real alerts arrived 5:20 PM.
- Supabase DB password rotated (Avy, 01:07 UTC); all 7 legacy secrets deleted.
- Branch model: `dev` created and protected; `sai` → `sai-dev`; planning-docs guard required on `dev`/`main`; Avy's docs in `avy_docs/` on `avy-dev`.
- Workday laptop: repointed to the org repo; runs on the new #35 code.
- Board audit: no dead boards.
- Cleanup: 10 merged branches deleted, finished Panes/worktrees archived.
