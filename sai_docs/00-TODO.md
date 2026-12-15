# To-do (updated Dec 14, 2026, ~10:30 PM PT)

Start here. Older docs are in `archive/`. Audit reports from Dec 14 are in `audit-2026-12-14/`. Branch model: feature → `sai-dev` → promote (strip `sai_docs`, **squash-merge**) → `dev` → `main`.

## ▶ Start here tomorrow (Dec 15), in order

Details for each are further down. Brain = Opus in the `sai-dev` home Pane; workers per [token plan]: astra only for design passes (medium effort, small steps), Codex terra for backend, Sonnet for small site work.

**A. PR #50 (release to `dev`): Avy's review** (see "Tomorrow (Dec 15) first" below)
1. Publish new jobs before resolving shortlinks (≈20 s delay today); resolve misses + backfill after publish. Codex.
2. Batch board closure (≈1,161 SQL statements → a handful, one transaction), with a bounded-SQL-count test. Codex.
3. Decide Jobright grace 14 → 30 days (6 of 10 ~19-day-old jobs still live). Sai.
4. Fix alert messages (Sai to screenshot what reads wrong; "Resolved: … recovered" already in #50). Sonnet.
5. Update the promotion branch, reply to Avy on #50, get it merged, release `dev` → `main`.

**B. After #50 reaches `main`** (rollout)
6. Apply migration `20261214000500` (Supabase SQL editor, or a Pane secret).
7. `! npx wrangler login` (link → Safari), Worker redeploy, add `postings.yml` to dashboard `TARGETS`, add `HEALTHCHECK_URL`, check `/status.json`.
8. Spot-check closures (boards after 24 h, non-tech titles, Jobright later).

**C. PR #51: status + analytics site — Sai doesn't like the current look; redesign before merging**
9. Sai says what's wrong (screenshot/notes). Inputs: the approved calm mockup (branch `ops-mockup`), Umami reference shots (in that worktree's `.pane/scratch/reference/`, never commit), live page at `/status`.
10. Design pass with astra (medium, one step, mockup only) → Sai approves → Sonnet ports it.
11. Polish: friendly names, Workday laptop + alert Worker components, 30-day bars / sources / incidents (needs Worker daily history in `/status.json`).
12. Harden analytics (service-role-only `track_page_view`, retention). After #50: rebuild `promote/analytics` from `dev`, retarget #51; after merge: migration `20261215000100`, seed `site_owners`, `ANALYTICS_SALT` in Vercel.

**D. Discord + the DM bot** (plan: `14-discord-bot-plan.md`; draft email to Avy is in Gmail, unsent)
13. Send Avy the Discord plan draft (Sai says when), agree the 5 open questions (my picks: hourly digest, 20/day cap, start fresh on Supabase data, Cloudflare Worker + HTTP interactions).
14. Server reset: `#general`, `#announcements`, private `#alerts`; stop legacy channel posting. Sai/Avy.
15. Bot app + token (Pane secret) → matching + send queue (Codex, test-first, never DM a job twice, seed backlog by `date_posted`) → site "Discord notifications" toggle (Sonnet).

**E. Job-list fixes still open** (section 1 below)
16. Categories for every source (pipeline stores an inferred category). Codex.
17. 45-day window misses jobs first seen long ago in a feed. Codex.
18. Source filter hides jobs that also exist on a board. Sonnet.
19. Tracker "closed" badge should check all copies (identity). Sonnet.
20. Jobright laptop page check on `saidesktop` (`isDeleted`, ~8/run, stop on challenge), after #50. Codex.
21. Nissan Motor Corporation still top (tiny).

**F. Later / housekeeping**
22. Vercel deploy (`15-vercel-deploy.md`). 23. Scope `GH_PAT` + Avy removes the old deploy key. 24. Move the repo off `~/Desktop`. 25. Optional purge of closed, untracked rows > 90 days. 26. Ghost queued runs (support ticket, optional).

## New findings (Dec 14, 7:40 PM deep check)

| # | Finding | Urgency | Action |
|---|---|---|---|
| A | **Website postings refresh has never run on GitHub.** The `posting_snapshot` is 34h old (published by hand Dec 13); it expires at 48h (~2 PM PT Dec 15), then pay/sponsorship filters turn off on the site. The 03:23 UTC schedule didn't fire. | **High** | ~~Run on `main`~~ done Dec 15 03:59 UTC (success). Still: add `postings.yml` to the Worker `TARGETS` so it's dispatched like the pipeline (GitHub cron is unreliable). |
| B | ~~Dependabot/secret scanning off~~ **on since Dec 15.** on the public repo (both free). | Medium | Settings → Code security → enable Dependabot alerts + Secret scanning + Push protection. |
| C | 2 ghost queued runs from Dec 7 still listed (can't be deleted; #34 ignores them). | Low | Optional: GitHub Support ticket. |
| D | ~~`sai-dev` behind~~ synced with `main` Dec 14 night; `status-page` (107) and `vansh-dedup` (103, 2 uncommitted files) are far behind. | Before next work | Sync `sai-dev` from `dev` (check `sai_docs` count stays 33); rebase/merge `dev` into the feature branches before resuming them. |
| E | Avy's merged branch `cleanup/remove-notion` still on GitHub. | Low | Avy deletes it. |
| F | ~~Jobright never closes~~ handled in PR #50 (time rule) + laptop page check planned. Was: Jobright jobs never close (2,450 open and growing) because its feed is a rolling window. | Low/medium | Later: close Jobright jobs older than N days, or once they leave the window for long enough. |

## Done Dec 14–15 night on `sai-dev` (promoted in PR #50 → `dev`, awaiting Avy)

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
| #34 / status page | ~~No `/status.json`~~ added in PR #50 (needs Worker redeploy). Old note: the status page needs it (contract in `status-page/README.md` on branch `status-page`). |
| #35 | Nothing to do; watch the laptop log for "detail checks: N removed" when a job drops off a capped board. |
| Board audit | Empty but valid boards (Deel, OpenEvidence, Shield AI, Spotify): re-check in a few weeks. |

## Tomorrow (Dec 15) first: Avy's review of PR #50 (keep exact vansh dedup + 24h rule; two perf fixes)
1. **Shortlink resolution delays every new posting.** `pipeline.py` runs `resolve_jobs()` before `upsert_jobs()`; 40 uncached lookups at 0.5 s spacing = ~20 s before anything publishes (0 requests once cached). Fix (his suggestion): apply *cached* destinations before publishing, commit new jobs, then resolve cache misses + the historical backfill *after* publication (same limits, same original-URL guard). Accept a temporary duplicate; or at least move backfill after publish and give pre-publish resolution a small time budget. Test: a slow shortener never delays an unrelated board job.
2. **Board closure is ~1,161 sequential SQL statements** (283 boards × 4 + 29 Workday) vs 1 on `dev`; his local bench: 177 ms → 349 ms, and 182 ms → 7.66 s with 5 ms/call latency (illustrative). Job lookup did a seq scan. Fix: bulk-create missing checkpoint rows, lock them together in a consistent order, fetch open jobs for all successful boards in one query, batch checkpoint writes + closures in one transaction; keep Workday rules, stale-snapshot guard, reappearance reset. Add a regression test that SQL call count is bounded for 1 vs 283 boards.
3. **Fix the alert messages** (Sai, Dec 15). The live Worker still runs the old code: no #45 compact format and "All clear: …: failure — link" wording; PR #50 changes it to "Resolved: <target> recovered — <link>". Sai to say/screenshot what else reads wrong in `#alerts`, then fix in `internship-pinger/monitor.js` (test-first) and redeploy.
- Worker: Codex terra (test-first, both on one branch off `sai-dev`, then update the promotion branch). Reply on #50 when pushed.
- Also decide: Jobright grace 14 → 30 days (6 of 10 ~19-day-old jobs still live).
- PR #51 (status + analytics) is stacked on #50: after #50 squash-merges, recreate `promote/analytics` from `dev` + the analytics commits and retarget to `dev`.

## Next (planned Dec 14 night; nothing starts until Sai OKs each)

### 0. PR #50 (`promote/2026-12-15` → `dev`), open; waiting on Avy's review (emailed in a new thread Dec 14 night)
Squash-merge, then the release `dev` → `main`. After `main`:
1. **Supabase migration** `20261214000500_vansh_feed_dedup.sql` (view only). Who: Sai in the Supabase SQL editor, or the brain via a Pane secret (`secrets_request` for DATABASE_URL, run once, never printed). Then check: `feed_jobs` count drops about 160 and the site loads fast.
2. **Worker redeploy**: `cd internship-pinger && npx wrangler deploy`. Sai runs `! npx wrangler login` once (browser OAuth; Cloudflare only signs in on Safari, so copy the link there). Before deploy: check the dashboard `TARGETS` override; add `Internship-Watcher/internship-watcher:postings.yml`. After: `curl <worker>/status.json`, and confirm the next tick dispatches postings and alerts look compact. Also covers old item #2/#3.
3. Then: the healthchecks `HEALTHCHECK_URL` secret (Open now #1) in the same Cloudflare session.

### 1. Job lists: what's still wrong (from live data Dec 15)
**User-facing**
- ~~**Non-tech roles leak in.** SimplifyJobs files retail roles under "AI/ML/Data" (e.g. Tiffa…~~ done Dec 15 (`title_exclude`, in PR #50).
- **Categories are guesses.** Only Simplify rows carry a category (833 of 5,536); boards, Workday, vansh and Jobright have none, and the site infers from titles (`site/src/lib/classify.ts`). Option: store an inferred category in the pipeline so filters and counts agree. Medium task.
- **Duplicates visible until PR #50 + the migration ship** (e.g. Tiffany "Digital Product Analytics Intern" twice).
- **Stale Jobright rows** (2,293 out of the feed) stay open until #50 ships + 14 days.
- `first_seen` = earliest sighting anywhere, so a job a feed listed >45 days ago stays outside the default window when a board picks it up.
- The source filter (Simplify, Jobright) misses postings that also exist on a direct board.
- Pay/sponsorship filters depend on `posting_snapshot` (48h expiry); now dispatched every 12h once the Worker is redeployed.
- Small: "Nissan Motor Corporation" (4 jobs) still counts as top (single-word `Nissan` isn't prefix-matched on purpose).

- ~~Tracker doesn't show closed postings~~ done Dec 15 on `sai-dev` (badge, All/Open/Closed filter, CSV column). Follow-up: it marks "closed" from the tracked row only; if another copy with the same identity is still open (e.g. Simplify copy closed, board copy open), it should say open. Check by identity. Small, Sonnet.
- **Jobright closes by time, not truth.** Measured Dec 15: job pages (`jobright.ai/jobs/info/<id>`, robots.txt allows `/jobs/*`) are server-rendered; `__NEXT_DATA__` → `props.pageProps.dataSource.jobResult.isDeleted` (HTTP 200 either way; `hiddenJob` sometimes disagrees; `validThrough` useless; no employer URL). **Laptop run (saidesktop, home IP, 2.5s apart):** of 10 open Jobright jobs first seen Nov 26 (~19 days), 6 still live, 3 deleted, 1 hidden; Cloudflare challenged request 11 (the Mac run got challenged at 8). So a 14-day rule closes live jobs. **Proposed:** raise `jobright.missing_grace_days` default to 30 in PR #50 (awaiting Sai's OK). **Then (after #50):** a laptop job like the Workday detail checks: ~8 oldest unconfirmed IDs per run, stop + persistent backoff on `/_jr/security/challenge`, write results to Supabase via the `workday_laptop` role (new small table + grant migration), pipeline closes only `isDeleted=true`; time rule stays as the fallback. About 380 checks/day clears the backlog in about a week. Codex.
- **Data size**: 6,807 rows (5,698 open, 1,109 closed; Dec 15). Closing never deletes (tracker FK `on delete restrict`). Fine on the free tier; later, optionally purge closed rows older than ~90 days that no user tracked.

**Owner/pipeline**
- Spot-check closed jobs after the new rules: board jobs after 24h, Jobright after 14 days.
- Empty but valid boards (Deel, OpenEvidence, Shield AI, Spotify): re-check in a few weeks.
- ~~Dependabot alerts + secret scanning off (B); ghost queued runs (C).…~~ Dependabot alerts, secret scanning and push protection on Dec 15; 4 dev-only alerts fixed in PR #50. Ghost runs (C) still listed.
- Repo on `~/Desktop` (iCloud `* 2` duplicates; the guard now blocks them from PRs).

### 2. Status + analytics site (Sai's own, on Vercel; not Umami)
- **Decision Dec 15:** Sai builds his own status + analytics site (look of the friend's Umami dashboard, INTRN brand), hosted on Vercel. Not Umami, not Vercel Analytics.
- **Mockup v1 done** (astra, medium, ~cheap): branch `ops-mockup`, `ops-site/mockup/{status,analytics}.html` + `styles.css`. Umami reference screenshots (friend's data, never commit) in that worktree's `.pane/scratch/reference/`. Umami layout: metric cards (Visitors, Visits, Views, Bounce, Duration with % change) → visitors/views bar chart → tabbed ranked tables (Pages: Path/URL/Entry/Exit; Sources: Referrers/Channels; Environment: Browsers/OS/Devices; Location: Countries/Regions/Cities) → Traffic hour×weekday dot heatmap.
- **Next, after Sai's mockup feedback:** iterate the mockup in small steps; then build: (a) own page-view tracking: a tiny cookie-less beacon on the main site → an insert-only Supabase RPC (path, referrer host, country/device from Vercel headers, daily-salted visitor hash, no PII), rate-limited; (b) aggregate RPCs; (c) Next.js app (or a route group in `site/`) with public `/status` (Worker `/status.json`) and owner-only `/analytics` (Supabase auth, Sai/Avy). Codex/Sonnet for wiring; astra only for design passes.
- **Built Dec 15 (PR #51, stacked on #50):** `/status` (public) + `/analytics` (owner-only) in `site/`; seen locally with real run times. Polish: friendly component names (Pipeline, Website postings, Discord bot) instead of `repo/workflow.yml`; add Workday laptop + alert Worker components; 30-day uptime bars, Sources panel and incidents need the Worker to keep daily history in `/status.json` (`days` is empty today). After merge: apply `20261215000100`, seed `site_owners`, set `ANALYTICS_SALT` in Vercel.
- Hardening follow-up: `track_page_view` is executable by anon, so anyone with the public key can inject fake views (varying the visitor hash beats the 60/min cap). Fix: grant execute to `service_role` only and have `/api/collect` use `SUPABASE_SERVICE_ROLE_KEY` (Vercel env, server-only). Also add retention (delete `page_views` older than ~13 months).
- Old `status-page` branch (Cloudflare Worker, INTRN theme) is superseded once this ships; keep its `sanitize` whitelist idea.

### 3. Discord DM bot (with Avy)
Plan: `14-discord-bot-plan.md`. First decide its 5 open questions with Avy (digest vs instant, daily cap, unsigned users, reuse legacy code, where it runs; recommended: hourly digest, cap 20/day, Cloudflare Worker with HTTP interactions + a cron for sends, start fresh on Supabase data). Then pieces in order: server reset (Sai/Avy) → bot app + token (Pane secret) → matching + send queue (Codex terra, test-first, never DM a job twice) → site toggle (Sonnet). Seed backlogs by `date_posted` so the first DM isn't a flood. Send Avy the plan (the Dec 14 night email said "plan below" but didn't include it).

### 4. Vercel deploy
Checklist: `15-vercel-deploy.md` (Sai).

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
