# Morning brief: Dec 15, 2026

Prepared the night of Dec 14. Nothing has been pushed, posted to GitHub, or applied to production. The full agent reports are in [`reports-2026-12-14/`](reports-2026-12-14/).

## Branches and Panes

| Branch | Where | What it is |
|---|---|---|
| `sai` | main checkout | Your main dev branch: `origin/main` plus this brief. `origin/sai` on GitHub is behind until you push. |
| `frontend-sai` | `worktrees/frontend-sai` (Pane **frontend-sai**) | Avy's PR #29 (`frontend-redesign`), unchanged so far. |
| `pr29-fixes` | `worktrees/pr29-fixes` (Pane **pr29-fixes**) | 5 reviewed commits of non-frontend fixes for PR #29, to merge into `frontend-sai`. |
| `feed-close`, `vansh-dedup`, `workday-pages`, `laptop-alert` | their own Panes | Dec 1 work in progress, local only. Items 1–4 below build on them. |

Every fix starts from a failing test that reproduces the problem with real data.

## Start here

1. **Setup (about 15 minutes):** follow ["Morning prep" in `11-freehand-harness.md`](11-freehand-harness.md#morning-prep-in-order): Freehand, Node 22.18+, and the Pane MCP checks.
2. **Open the brain** (Opus, Claude Code) in the main checkout and say: *"resume from sai_docs/10-morning-brief-2026-12-15.md, use Freehand for A1"*.
3. **Answer the four decisions** at the bottom of this brief so nothing waits on you.
4. The brain then starts Part A: Freehand on A1 and Codex on A2 and A5, all in the `frontend-sai` Pane.

---

## Part A: PR #29 (Avy is waiting on this)

Avy's Dec 13 email: review PR #29, post blockers on the PR, and label everything else as a follow-up. The frontend looked good on localhost.

### A1. Site change needed before merge (blocker)

**Watch search permanently loses matches when more than 100 arrive between checks.**

- `site/src/app/api/feed/watch/route.ts` returns the newest 100 matches plus `more: true`.
- `site/src/components/feed/search-watch.tsx:48` ignores `more`, and the watch's `startedAt` never moves forward.
- The next check therefore returns the same newest 100, all already seen, and matches 101 and older are never shown or alerted.
- **Example:** a broad watch left open overnight while the laptop sleeps. The badge shows "99+" with no hint that anything was dropped.

**Fix:**
1. The server returns matches oldest-first after a cursor `(firstSeen, id)`, plus `more`.
2. The client advances the cursor to the last hit it received, and keeps fetching while `more` is true, up to about 5 pages per check.
3. If it still hasn't caught up, it moves the cursor anyway and shows "100+ new roles" with a link to the feed instead of listing titles.
4. One desktop notification per batch, not one per page.

This also fixes a second problem: the `seen` list is capped at 500, so on a long watch an old match can alert again.

**Test first:** a watch with 150 matches across two checks must surface all 150 exactly once.

### A2. Small site fixes to include in the same branch

- The unread banner never clears when the feed's posted window isn't 45 days. `search-watch.tsx:154` compares against `feedHref(filters)`; it should compare against `watchQuery(filters)`.
- Pin Node 22.18+ (`engines` or `.nvmrc`). `npm test` fails on Node 22.15, which is what this Mac has.
- Tracker links skip the URL check the feed uses (`tracker-table.tsx:163`). Use `postingUrl()` and render plain text when it returns null.

### A3. Follow-ups to post on the PR but not fix now

- Tracker history is capped at 500 events per page (`tracker.ts:36`).
- No per-user cap on "Not interested" rows.
- A failed verify step doesn't roll back a published snapshot.
- The CSV export has no UTF-8 BOM, so Excel garbles accented names.
- Ashby job details download the company's whole board on each click.

### A4. Already done in `pr29-fixes` (not pushed)

1. The alert service watches the "Refresh website postings" job: it alerts on failure, or when there's no success in 14 hours. It doesn't dispatch the job, and pipeline and bot behaviour are unchanged.
2. HANDOFF rollout order: merge, apply both migrations, run the refresh on main, `npm run verify:postings`, then set `POSTING_INDEX_SOURCE=supabase` and redeploy.
3. Cursor keywords cut from three to one (`Anysphere`).
4. Company keywords now match regardless of capitalisation. Before this, mixed-case keywords never routed a job to the top channel.
5. Changelog entry.

Tests: 198 Python OK (15 database tests skipped locally), and the alert service passes 12/12.

### A5. Database changes

The two new tables, `posting_snapshot` and `recommendation_dismissals`, apply in the right order:
- Anonymous visitors can only read the snapshot.
- Dismissals are isolated per user.
- If the site deploys before the database changes, it falls back without crashing.

A Codex agent was applying them to a throwaway Postgres and adding a `posting_snapshot` access test to `rls_test.sql`. **Not finished.** I stopped the agent at night: it was about to compile Postgres from source. Its run of the 56 non-database Python tests showed 9 import errors, all `No module named 'requests'` in its throwaway Python. That was a setup problem, not real failures. PR #29's `db` check on GitHub (migrations plus `rls_test.sql` on Postgres 17) already passes. **Still to do:** add the `posting_snapshot` read-only test to `rls_test.sql`. Put it in a PR and GitHub's `db` check runs it, so no local Postgres is needed.

### A6. Morning steps for PR #29

1. Fix A1 and A2 test-first on `frontend-sai`.
2. Merge `pr29-fixes` and the database test into `frontend-sai`, and run all suites.
3. Push `frontend-sai` and open a PR **into `frontend-redesign`** so Avy merges your contributions into his PR.
4. Post the review on #29 (draft: [`reports-2026-12-14/pr29-review-draft.md`](reports-2026-12-14/pr29-review-draft.md)) and reply to Avy's email.

---

## Part B: Pipeline, Workday and alerts

### Where things stand (Dec 14)

- **`pipeline.yml`:** 0 failures in 7 days. A run every 10.0 minutes, median 33 seconds. The Cloudflare Worker drives the 10-minute rhythm; GitHub's own cron fires only 1–2 times a day.
- **New jobs:** about 250–400 a day on weekdays, about 40% of that on weekends. Every source is producing.
- **Only failing sources:** the xAI, Cursor and Chroma boards (HTTP 404). PR #29 removes them.
- **Workday laptop:** running fine; 763 Workday jobs were refreshed within 2 hours of 09:00 UTC.
- **Discord bot:** posting real new jobs (median 0.9 days old), not re-posting old ones.

### How alerting works today, and the gaps

| What fails | Who finds out today | Gap |
|---|---|---|
| Laptop off, asleep or the task broken | healthchecks.io emails **you only** (`WORKDAY_HEALTHCHECK_URL`, 30-minute period, 1-hour grace) | Avy never hears about it. |
| Laptop data stale in Supabase | Nobody. `pipeline.py` logs `[warn] Laptop Workday results unavailable: ValueError`, exits 0, and the run shows green. | **Silent.** On Dec 10–11 about 790 Workday jobs were missing for up to 26 hours. |
| `pipeline.yml` fails or stops running | The Worker posts to Discord (failed run, or no success in 25 minutes) | Covered. |
| Website refresh job fails | Nobody yet | Fixed in `pr29-fixes` (A4.1); needs the Worker redeployed after merge. |
| Runs stuck "queued" | Nobody | 2 runs have been stuck since Dec 7. Cosmetic. |

### The 7 items

**1. Make Workday downtime visible (branch `laptop-alert`).** *Biggest gap.*
- **Problem:** when laptop results are stale, the pipeline drops every Workday job and still reports success. The Dec 1 `laptop-alert` work writes a staleness flag that nothing reads.
- **Fix:**
  - Store `workday_error` and `workday_age_hours` in the health summary that `pipeline.py` already writes to Supabase.
  - Have the Worker read it and alert when laptop data is more than about 3 hours old. Re-alert each hour, and send an "all clear" when it recovers.
  - Optionally show a banner on the site: "Workday jobs temporarily unavailable".
- **Decision needed:** where alerts go. Options: the same Discord channel the Worker already posts to (easiest, and Avy sees it too), email, or a GitHub issue.
- **Test first:** a pipeline run with 4-hour-old laptop results must produce an alert.

**2. Stop wrongly closing live Workday jobs (branch `workday-pages`).**
- **Problem:** boards are cut off at a page limit, so jobs past it look "gone" and get closed. 9 live jobs were closed on Dec 1 (GE Vernova 5, ASML 2, CACI 1, NVIDIA 1).
- **Fix:** on a board that hit its page limit, check each missing job directly before closing it. Workday returns 403 "S22" for removed jobs. Never close a job because it's missing from a cut-off board.
- **Test first:** replay the 9 known cases.

**3. Close aggregate jobs that leave their feed (branch `feed-close`).**
- **Problem:** none of the 4,200+ Jobright, Simplify or Vansh rows has ever been closed, so "open" really means "ever seen". The site shows jobs that left their feed days ago.
- **Fix:**
  - For SimplifyJobs and vanshb03, close jobs missing from the feed (verified on Dec 1: exactly the 26 and 24 inactive jobs).
  - **Exclude Jobright**: its README lists only the newest 100 postings per repo, so "missing" doesn't mean closed.
  - Keep the 50% guard against a broken feed closing everything.

**4. Cross-source duplicates (rework `vansh-dedup`).**
- **Problem:** 281 duplicate groups on the site, and about 8% of Discord posts are repeats. The fingerprint is company + title + location + terms, and two things defeat it:
  - **Terms:** Simplify says "N/A" while Vansh says "Summer 2027".
  - **Location wording:** "NYC" vs "New York, NY", ", United States" suffixes, "Remote in USA" vs "Remote, United States".
- **Fix:**
  - Treat empty or "N/A" terms as matching anything.
  - Normalise locations.
  - Resolve `go.vansh.nyc` short links (they redirect to the real posting, giving exact matches for 120 of 215 Vansh rows). Cache each one.
  - Keep genuinely different locations separate (Northrop Chantilly vs Melbourne).
- **Test first:** the 18 duplicate groups the pipeline report found.

**5. Discord volume (decide with Avy; the code lives in the bot repo).**
- **Why so many posts:**
  - Each job goes to about 2 channels: main or top, plus each matching role channel.
  - 51% of posts have no season listed (Jobright never has one, and Simplify uses "N/A"). `keep_unknown_terms: true` lets them all through.
- **Options:**
  - Unknown-season jobs go to a low-priority channel or a daily digest.
  - The main channel gets only top companies, and role channels get the rest.
  - Require "2027" in the title for Jobright.
- **Check first:** which `DISCORD_WEBHOOK_*` secrets are actually set.
- **Leave `max_discord_per_run` at 50.** It isn't limiting anything and guards against catch-up bursts.

**6. Remove dead boards.** PR #29 removes xAI, Cursor and Chroma here. The bot repo still lists Chroma.

**7. Housekeeping.**
- Cancel the stuck runs (pipeline 47900093443 and 47900841441, plus one in the bot repo).
- Watch the first fingerprint expiries this week, which start Dec 14. Exact ids never expire, so no re-posts are expected; confirm over 2–3 days.

### Extra findings from the Workday report (Dec 14)

- **Outage confirmed from the jobs table:** no Workday writes from about Dec 10 07:00 to Dec 11 05:30 UTC, then a catch-up burst (32 new, 33 closed). Jobs were not wrongly closed during the gap. The pipeline logs for that window weren't readable (API quota used up), so that side is unconfirmed.
- **Silent partial outages too:**
  - Dec 5, 07:40–09:30 UTC: 28 of 29 boards were skipped (Cloudflare block).
  - Dec 7: 21 boards skipped.
  - Skipped boards are not counted as failures, so nothing alerts.
- **Backoff hides outages from Healthchecks:**
  - When Workday blocks the laptop, it backs off for up to 6 hours, writes nothing, and still sends the **success** ping.
  - Results go stale after 3 hours, so the pipeline goes blind while Healthchecks stays green.
  - **Fold into item 1:**
    - send `/fail` (or no ping) during backoff or when boards fail
    - cap the backoff below 3 hours, or align the two limits
    - log the stale reason and age instead of just `ValueError` (`watcher.py:564-566`)
- **Truncation is invisible:** the laptop drops the `truncated` flag before writing. The likely truncated boards are **Walmart** (90 of a 100-job cap open, with jobs flapping in and out at the boundary) and **CACI** (still the default 5-page cap).
  - **Fold into item 2:** add `total`/`truncated` per board via a v2 results schema (accept v1 too), then raise `max_pages` for Walmart and CACI.
- **Orphan rows:** 19 open Adobe Workday jobs, frozen since Nov 26 after Adobe was removed from config, are never closed and may show as live on the site. Closing them is a **production database write**: needs your OK.

### On your Windows laptop

- Nothing to do right now; it's running fine.
- `run_workday.ps1` runs `git pull --ff-only` each time, so merged fixes reach the laptop automatically.
- Check the Workday report in `reports-2026-12-14/workday-report.md` for what caused the Dec 10–11 outage. The usual causes:
  - the laptop slept or the lid closed (power settings in `laptop/README.md`, step 4)
  - Windows Update rebooted it
  - Wi-Fi dropped
- **Checklist for the Dec 10–11 gap:**
  1. Read `laptop\workday.log` (and `.1` to `.5`) for Dec 10. No "Starting" lines means the laptop was asleep, off or signed out. An `ERROR:` line names the cause.
  2. Task Scheduler → `InternshipWatcherWorkday` → History: check Last Run Result and that the task is still enabled.
  3. Run `powercfg /lastwake`, `powercfg /sleepstudy` and `powercfg /requests`. Make sure sleep on AC is set to Never, closing the lid does nothing on AC, and wake timers are on. In Event Viewer (System → Kernel-Power, IDs 41, 42 and 107), check sleep and reboot times.
  4. Check the task's logon type: S4U (`-NoPassword`) survives reboots, `-LoggedOnOnly` doesn't. A Windows Update reboot fits the timing.
  5. Confirm the `WORKDAY_HEALTHCHECK_URL` and `WORKDAY_DATABASE_URL` user environment variables are still set.

---

## Part C: Cleanup (needs your OK)

- **Delete merged remote branches** on Avy's repo (tell him first): `cleanup-workday-handoff`, `handoff-2026-11-29`, `pinger-multi-repo`, `dependabot/pip/requests-2.34.2`, `avy-dev` (PR #18 was squash-merged).
- **Archive the old `sai` Pane** (`worktrees/sai-1`, idle since Dec 1). It deletes the Dec 1 real-data check files; copy them first if you want them.
- **Keep** `_reserve/b4932458`, a spare folder Pane keeps ready for new Panes.
- **Pushing `sai`** updates `origin/sai`, which is behind. The repo is public, so this brief becomes public too if you push it.

## Decisions for the morning

1. Where Workday and outage alerts go: Discord (recommended), email, or a GitHub issue.
2. Discord volume: digest or low-priority channel for unknown-season jobs? Raise it with Avy.
3. OK to push `frontend-sai` and open the PR into `frontend-redesign` once A1 and A2 are done?
4. Cleanup approvals in Part C.
