# Workday laptop job: health check (2026-12-14)

Read-only investigation. Nothing was changed, pushed, commented or written to the database.

## Verdict

- **Running fine right now.** All 29 configured boards were last seen about 1.5 h before the check, and 763 jobs are open across them. The laptop checkout is also current: local HEAD equals `origin/main` (12811b62), and `run_workday.ps1` runs `git pull --ff-only` on every run.
- **The 20 h outage on Dec 10-11 is real.** The jobs table shows no Workday writes from about Dec 10 07:00Z to Dec 11 05:xxZ. That matches the Healthchecks DOWN/UP times.
- **The pipeline did not notice the outage.** That is by design: stale results quietly skip Workday and never alert.
- **No branch is needed to fix the outage itself.** It was a laptop-side gap (asleep, off, or signed out). Sai needs to check the laptop; see "What Sai must check on the laptop".
- **Three optional hardening changes** are listed under "Optional code changes". None is urgent.

## Unverified items

**The Dec 10 08:50Z to Dec 14 pipeline logs were not read.**
- I pulled 1,925 run logs with `gh run view --log`. That used up the shared 5,000/hr GitHub API quota (reset 09:58Z).
- The 584 runs from 2026-12-10T08:50Z onward therefore came back empty. They are not "no warnings".
- So the pipeline-side proof for the outage window (the `[warn] Laptop Workday results unavailable: ValueError` line, and a drop of about 29 in the "Sources: N OK" count) is **not confirmed**.
- Sai or the orchestrator should know I used the shared quota.
- To confirm later, once the quota is back (about 3 API calls per run):
  - Run `gh run view <id> --log | grep -E "Laptop Workday|Sources:"` on a few runs between Dec 10 11:00Z and Dec 11 05:30Z.
  - Expect the warning and "Sources: ~287 OK".
- The outage evidence below therefore comes from the **jobs table**, not from the logs.

**Page-cap truncation was not measured.**
- Measuring it needs each board's raw `total`.
  - `public.workday_results` is not readable with the anon key.
  - The laptop drops the `truncated` flag before writing.
- I did not call Workday from this Mac. It probably shares the laptop's home IP, and a Cloudflare 429 would trigger the laptop's backoff.

**Healthchecks.io and the laptop's `workday.log` were not inspected.** I have no access to either.

## (a) Stale windows in the last 14 days

Evidence: pipeline logs for runs 2026-11-30 to 2026-12-10T08:40Z (1,341 runs read OK), plus the jobs table for the later period.

- All 1,942 pipeline runs since Nov 26 concluded success. There were 1,900 `workflow_dispatch` runs (the Cloudflare pinger) and 40 `schedule` runs.
- Across the 1,341 readable runs, **0** showed `[warn] Laptop Workday results unavailable`. Whole-file staleness (older than 3 h) did not happen before Dec 10.

**Dec 10-11 outage (jobs-table evidence only):**

| Evidence | Value |
|---|---|
| Healthchecks DOWN / UP (given) | Dec 10 09:32Z / Dec 11 05:32Z. DOWN minus 30 min period minus 1 h grace puts the last good ping at about 08:02Z. |
| Workday `first_seen` by hour | Last new job at Dec 10 06:xxZ. None from 07:00Z to 04:59Z on Dec 11. Then **32 new in the 05:xxZ hour**. |
| Workday `closed_at` by hour | Closes continue at 1-4 per hour until Dec 10 08:xxZ, then none until **33 closes in the Dec 11 05:xxZ hour** (16 different tenants). |
| Interpretation | The pipeline kept skipping Workday during the gap, so jobs were not closed in error. After the first laptop write, it caught up on 20 h of changes at once. |

Dec 10 00:xxZ also shows a burst of 12 Walmart `first_seen` and `closed_at` entries (see (b)).

Whole-file staleness would also have lasted until the laptop's next successful write, which is why the logs should show about 18.5 h of warnings: from about 11:00Z (the 3 h freshness limit after the last write) to 05:32Z. That is **unconfirmed** (see above).

**Partial windows (some boards skipped, whole file fresh).** These come from the "Sources: N OK" count falling below the usual 316. Skipped boards are not counted as failed.

| Window (Z) | Boards skipped | Likely cause |
|---|---|---|
| Dec 1 to Dec 3, about 24 short windows of 1 to 18 runs each | 2 to 10 | Individual board fetch errors on the laptop. They stop after Dec 3 22:00Z. |
| Dec 5 07:40 to 09:30 (12 runs) | **28 of 29** | Workday block (429/Cloudflare) and cooldown. Only the first board completed. Back to normal at 09:40. |
| Dec 7 17:10 to 18:00 (6 runs) | 21 | Probable partial block |

- Dec 5 03:50Z (162 OK, 157 failed) was a one-run non-Workday network blip.
- These partial skips produce **no `[warn]` line**. They appear only in the OK count. The only pipeline visibility into them is the health JSON.
- Chronic non-Workday warnings: `xai` (greenhouse), `cursor` and `trychroma` (ashby) return 404 on about 1,340 runs. `andurilindustries` and `spacex` have occasional ReadTimeouts. This is unrelated noise.

## (b) Per-board coverage

Source: public Supabase `jobs` where `id like 'workday:%'` (1,237 rows, 782 open, 455 closed). Counts are post-filter (season and keywords), not raw fetch size.

- **Every configured board is returning jobs.** None has 0 open. All have `last_seen` about 1.5 h old, and the 763 open jobs match the brief.
- Boards with 0 new jobs in 7 days: Entegris, Nissan, Allegion, Sierra Nevada and Vanguard. Quiet is plausible, not broken.
- **Orphan rows:** 19 open `workday:adobe/...` jobs are frozen at `last_seen` 2026-11-26 (Adobe is no longer configured). They are never closed, because closing only happens for configured boards. They inflate the open total (782 versus 763 live) and may show on the site as live. One `salesforce` row is already closed.

| Board | Cap (jobs) | Open | Closed | Notes |
|---|---|---|---|---|
| Walmart | 100 | 90 | 25 | **Likely truncated.** 90 of 100 open, and all 90 have "intern" in the title. 10 of 25 closes happened under 6 h after first seen. Dec 10 00:xxZ had 12 jobs appear and close in the same hour. That looks like jobs sliding in and out at the rank-100 boundary. |
| NVIDIA | 200 | 64 | 16 | max_pages 10 (the earlier fix). Low churn. |
| ASML | 200 | 43 | 41 | max_pages 10. 41 closed is high, but 0 closed under 6 h. |
| GE Vernova | 200 | 2 | 11 | max_pages 10. Small. |
| CACI | 100 | 4 | 11 | **Still the default 5-page cap**, with no `max_pages` override. Earlier notes found a live job closed past the cap. Unmeasured. |
| RTX (globalhr) | 200 | 11 | 56 | 6 closed under 6 h, so some flapping. |
| GlobalFoundries | 100 | 67 | 29 | 5 closed under 6 h |
| General Motors | 100 | 31 | 23 | 9 closed under 24 h |
| Northrop Grumman | 200 | 5 | 52 | Heavy turnover, no flapping |
| Booz Allen | 100 | 9 | 46 | Heavy turnover, no flapping |
| Marvell | 200 | 22 | 10 | |
| Applied Materials | 200 | 32 | 14 | |
| Sierra Nevada | 200 | 4 | 6 | |
| 16 other boards | 100 | 4 to 74 | 0 to 29 | HPE 74, ADI 54, KLA 45 and Aerospace 28 open. No notable churn. |
| Vanguard | 100 | 11 | 0 | |

**Conclusion on truncation:** Walmart and CACI are the strongest suspects. The brief's GE Vernova, ASML and NVIDIA already have a 10-page cap, and I cannot show they are still truncated. This needs raw `total` per board to settle.

## (c) Laptop scripts: what Sai must check

I read `workday_fetch.py`, `workday_results.py`, `laptop/run_workday.ps1`, `laptop/install_task.ps1`, `laptop/README.md` and `sai_docs/09-workday-laptop.md`.

**What the scripts already do:**
- The task runs every 30 min (`-Once` trigger with repetition). It has `StartWhenAvailable`, `WakeToRun`, battery allowed, a 20 min limit and `MultipleInstances IgnoreNew`.
- Each run does `git pull --ff-only` first, so the laptop always runs the latest `main`. This includes `config.json` changes.
- Python dependencies are only `requests` and `psycopg[binary]`. They are already in `requirements.txt`. No new third-party import exists in the laptop's import chain, so no `pip` update is needed.
- `laptop/.workday_backoff.json` and `workday.log*` are gitignored, so they cannot block the pull.

**What Sai should check on the laptop for the Dec 10-11 gap:**
1. `laptop\workday.log` (and `.1` to `.5`) around Dec 10 02:00 to Dec 10 23:30 local time. The timestamps are ISO with offset.
   - No "Starting" lines in the gap means the laptop was asleep, off, signed out or the task did not run. This is the likely case, because the first success came at 05:32Z, the instant it came back.
   - An `ERROR:` line means check the text: `Watcher git pull failed`, `WORKDAY_DATABASE_URL is not set`, or `Workday fetch or push failed`.
   - A Cloudflare block line means a cooldown (see below).
2. Task Scheduler: `InternshipWatcherWorkday` > History tab (enable it if it is off). Check Last Run Result and that the task is still enabled.
3. Sleep and power: run `powercfg /lastwake`, `powercfg /sleepstudy` and `powercfg /requests`.
   - Confirm sleep is Never on AC, lid close does nothing on AC, and wake timers are enabled.
   - `WakeToRun` only works if wake timers are allowed. It does not wake a lid-closed laptop on battery or in some modern-standby states.
   - Event Viewer > System, source Kernel-Power (IDs 41, 42, 107) shows sleep and resume times.
4. Confirm the logon type. S4U (`-NoPassword`) runs when signed out. `-LoggedOnOnly` does **not** survive a reboot or sign-out until Sai signs in. A Windows update reboot would match "back at 05:32Z".
5. Confirm `WORKDAY_HEALTHCHECK_URL` and `WORKDAY_DATABASE_URL` are still set as user environment variables.

I can't tell from here which of these caused the gap.

## Design gaps found (they explain why the outage was silent)

1. **The pipeline never alerts on stale or partial laptop results.**
   - Stale results are logged as `[warn] ... ValueError`. The message (age or "No laptop results") is dropped; only the exception type is printed.
   - Skipped boards are marked `skipped`, which `source_health` excludes from failures and stale counts.
   - Only Healthchecks and the pinger tell Sai.
2. **Backoff versus freshness mismatch.**
   - Backoff doubles from 30 min up to 6 h (`BACKOFF_MAX`), but results go stale at 3 h (`RESULTS_MAX_AGE`).
   - During backoff `workday_fetch.py` returns 0 without writing, and `run_workday.ps1` then sends a **success** ping. So Healthchecks stays green while the pipeline is blind.
   - The same applies when a block leaves 28 boards `ok: false`: the run exits 0 and pings success. Partial outages like Dec 5 and Dec 7 never alert.
3. **Truncation is invisible.** `fetch_workday` sets `SOURCE_HEALTH[url]["truncated"]`, but `_fetch_board` drops it. The stored board result has only `ok`, `error` and `jobs`, and the validator rejects extra keys.
4. **Orphaned jobs** from removed boards (Adobe, 19 rows) stay open forever.

## Is a branch needed?

**Not to fix the outage.** The laptop needs checking and no code change would have prevented the sleep.

If Sai wants it hardened, these are the options. Nothing was changed:

1. **Log the age or reason on stale results.**
   - `watcher.py:564-566` prints only `type(exc).__name__`. Include the message (stale age, no row).
   - Optionally emit a summary line "Workday skipped: N boards (stale|partial)".
   - Small and low risk. Needs a test.
2. **Make laptop gaps and partial results visible.**
   - Do not send the success ping when boards are `ok: false` or backoff is active; send `/fail` or no ping. In `laptop/run_workday.ps1`, `collect()` returns None during backoff. Change it so the script treats that as non-success.
   - Align `RESULTS_MAX_AGE` (3 h) with the maximum backoff, or cap `BACKOFF_MAX` below it.
   - Optionally count skipped Workday boards in health so the pinger or an issue can surface long gaps.
3. **Record truncation.**
   - Add `total` or `truncated` per board to the results, via a schema v2 that the validator accepts alongside v1, so the laptop (auto-pulling) and the pipeline can deploy independently.
   - Then raise `max_pages` only for boards that need it (Walmart and CACI first).
4. **Close orphan rows.** A one-time cleanup of the 19 Adobe rows (and any other removed boards). This would be a **production DB write** and needs Sai's go-ahead. I did not do it.

Per the project's rules, any fix should start with a failing test that reproduces the problem, and CHANGELOG needs an Unreleased entry.

## Other notes

- `origin/main` has no new commits since 12811b62 (2026-11-30), so the laptop has no pending code to pull.
- Scratch data (run list, per-run log extracts, jobs dump) is under `$PANE_SCRATCH_DIR/wd/`. It contains no secrets. The anon key was used from `site/.env.example`; the DB URL and Healthchecks URL were never touched.
