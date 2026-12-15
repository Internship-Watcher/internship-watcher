# To-do (updated Dec 14, 2026, evening)

Start here. Older docs are in `archive/`. Audit reports from Dec 14 are in `audit-2026-12-14/`.

## Now: blocking

| # | What | Who | Notes |
|---|---|---|---|
| 1 | **New `GH_PAT`** in the Cloudflare Worker: classic token, scopes `repo` + `workflow` | Avy | The current token can't dispatch the org repo; the Worker only starts the bot. Sai's cover loop starts the pipeline every 10 min until then (only while his Claude session is open). Details in `HANDOFF-SAI-2026-12-14.md` on branch `laptop-alert`. |
| 2 | Merge **#34** (alerts + heartbeat), then **#38** (Retry-After), then **#31** (psycopg) | Avy approves; Sai approves #31 | All up to date with main; tests green. Delete `HANDOFF-SAI-2026-12-14.md` before merging #34. |
| 3 | **Ghost queued runs** (Dec 7: 47900841441, 47900093443, bot 47900093450) can't be cancelled or deleted, even by an org owner | Avy/Sai | #34's stuck-run check would alert on them forever. Either #34 ignores queued runs older than ~7 days, or GitHub Support purges them. Decide before #34 goes live. |

## Alerts rollout (after #34 merges)

1. Discord: create private `#alerts` (Sai + Avy) → webhook → Worker secret `DISCORD_WEBHOOK_URL`. The Worker has none today, so its alerts have never been delivered.
2. Cloudflare: `INCIDENTS` SQLite Durable Object binding; `PIPELINE_HEALTH_TOKEN` (Worker secret + GitHub `production` secret); GitHub variable `PIPELINE_HEALTH_URL`.
3. healthchecks.io: new check `internship-pinger` (period 10 min, grace 20 min, email Sai + Avy) → Worker secret `HEALTHCHECK_URL`.
4. Put `TARGETS` in `internship-pinger/wrangler.toml` `[vars]` so a deploy doesn't wipe it.
5. Deploy, then confirm: Worker-triggered runs appear, heartbeat goes green, a test alert reaches `#alerts`. Steps: `internship-pinger/README.md`.

## Follow-ups left open by merged PRs

| From | Follow-up |
|---|---|
| #36 feed close | Company boards (Greenhouse/Lever/Ashby, `db.close_missing_jobs`) still close a job the first time one scan misses it. Apply the same 24h + second-snapshot rule. Asked Avy; Sai does it if he doesn't. |
| #36 | Closings are working (open SimplifyJobs 1,215 → 969, vanshb03 722 → 623 by Dec 15 00:20 UTC). Spot-check a few closed jobs after 24h. |
| #37 site hardening | Not done: the watch client has no special handling for a 429; the invalid-date guard in `job-details.tsx` (c1 audit follow-up) was skipped. Small. |
| #29 | `supabase/.temp/cli-latest` was committed by accident. Remove it and add `supabase/.temp/` to `.gitignore`. |
| #35 Workday | Nothing to do. Detail checks run only when an open job drops off a capped board; the first run with the new code was clean. Watch the laptop log for "detail checks: N removed" when it happens. |
| Board audit | Empty but valid boards (Deel, OpenEvidence, Shield AI, Spotify): re-check in a few weeks; remove any still empty. |

## Projects (next)

| # | Project | Worker | Notes |
|---|---|---|---|
| 1 | **Duplicates across sources** (vansh shortlinks) | Freehand + astra | Paused mid-way on branch `vansh-dedup` (main work committed). Resume the Freehand session `20261214-144132-d5942a` after the ChatGPT limit resets. |
| 2 | **Status page** | Sonnet | Built on branch `status-page` (site theme). Decide: keep it, or rework to the Operations style (health strip + jobs table). Reads `/status.json` from the Worker, which #34 still needs to serve. |
| 3 | **Site analytics** | — | Vercel Analytics (once hosting moves to Vercel) or a friend's Umami instance. |
| 4 | **Frontend site design work** | Sai decides scope | |
| 5 | **Discord** | — | Plan in `14-discord-bot-plan.md`: reset the existing server to `#general` / `#announcements` / private `#alerts`; stop the legacy bot's channel posting; then a new per-user DM bot driven by site preferences. Needs Avy (legacy bot repo; Sai has read-only). |

## Repo cleanup

- Done Dec 15: #42 merged (legacy scripts, HANDOFF trim, `supabase/.temp/`); 10 merged branches deleted; finished Panes/worktrees archived. Avy's cleanup items posted on #34. Avy deleted the handoff file and pushed a ghost-queue fix to #34.
- Open: rotate the Supabase DB password (Sai); delete the 7 legacy bot secrets from the `production` environment after confirming the bot repo has its own copies.

- Done (legacy-cleanup): removed `state_snapshot.py`, `trim_health_noise.py` and their tests. `discover_boards.py` stays (documented board-finding tool).
- When the legacy bot is retired: remove the Notion/JSON-export paths from `watcher.py` (`notion_sync.py`, `net_safety.py`, `site_export.py`, `legacy_board_sources.json`) carefully, since the pipeline still runs through `watcher.py`.
- Done (legacy-cleanup): `HANDOFF.md` historical notes moved to `archive/handoff-2026-11-29-historical.md`; open items copied above.
- PR #41: branch model in CLAUDE.md/README; Avy's planning docs moved to `avy_docs/` on `avy-dev`.

## Still open from the Nov 29 handoff (moved to `archive/handoff-2026-11-29-historical.md`)

- **Security: rotate the Supabase database password.** It appeared in a Claude session's output on Nov 25. Reset it in Supabase, then update GitHub `production` → `DATABASE_URL` and the Pane secret. Check with Avy whether this was already done.
- Rotate the Notion token (legacy bot); remove the old deploy key "internship-watcher bot (watch.yml)" from `internship-watcher-state`; remove this repo's unused Discord/Notion secrets.
- Scope `GH_PAT` to Actions only with an expiry once the bot repo is in the org.
- Before per-user Discord DMs: seed new backlogs by `date_posted` so widened filters don't flood users with old jobs.
- Saved jobs: `user_jobs` points at the row a user saved; once a board copy appears the card shows the board row, so a job saved from a feed copy can look unsaved and be saved twice. Check whether #29 fixed this.
- `first_seen` is the earliest sighting anywhere, so a job a feed listed >45 days ago stays outside the default window even when a board picks it up today.
- Source filter (Simplify, Jobright) misses postings that also exist on a direct board, because the row shown is the board's.
- Top routing: a company with `"top": false` that matches `simplify.company_keywords` (Rockwell Automation, Sierra Nevada, Motorola Solutions) still routes to the top list.
- `laptop/README.md` still opens with the old git-results setup; rewrite it around the Supabase path (currently only in `09-workday-laptop.md`).

## Waiting on Avy (from the emails)

- Hosting: Vercel, managed by Sai?
- Dependabot alerts on?
- Write access on `internship-watcher-discord`, or move it into the org.
- The two probe workflows ("checkout v7 probe", "Workday probe"): keep disabled or remove?
- OK to email him from the heartbeat (healthchecks.io)?

## Housekeeping

- The repo lives in `~/Desktop`, which iCloud syncs; it created duplicate git files (`sai 2`, `index 2`) that broke a fetch. Move the repo out of Desktop (e.g. `~/Code`).
- Done: `sai-dev` (renamed from `sai`) is on GitHub (your working docs). **PR #39** removes `sai_docs/` from main and points main's docs at the `sai` branch (needs Avy's review). Don't merge main into `sai-dev` without keeping your sai_docs.
- Tailscale on the Mac signed itself out once; keep it connected for laptop access.
- Archive finished Panes and worktrees: `worker-heartbeat` (merged into #34), `workday-pages`, `site-hardening` and `feed-close` (merged), `status-page` and `vansh-dedup` (keep until done).
