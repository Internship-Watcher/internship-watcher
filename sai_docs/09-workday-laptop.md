# Workday laptop handoff

## Supabase setup

GitHub runners are blocked by Workday's Cloudflare, so the Windows laptop fetches the Workday boards from a home network and writes the validated results to one row in Supabase (`public.workday_results`). `pipeline.py` reads that row when `config.json` sets `"workday_source": "laptop"` (it does), accepts it only if it is less than three hours old, and otherwise skips Workday quietly at first. If a row remains stale for 12 hours beyond that freshness window, or results remain missing or invalid for 12 hours, the Supabase health summary reports `workday:laptop-results` as down. This health alert does not make scheduled runs fail. The current pipeline records source health in Supabase and logs the summary; it does not open GitHub source-down issues. No workflow change, results repo or deploy key is needed.

Setup:
1. Apply `supabase/migrations/20261129000000_workday_results.sql` (table + restricted `workday_laptop` login that can only write that table).
2. Apply `supabase/migrations/20261214000400_workday_check_candidates.sql` (read-only view of open Workday board/ID pairs for the laptop; no access to the jobs table or user data).
3. Set the login's password out of band, never in git: `alter role workday_laptop password '<random 32+ chars>';`
4. On the laptop, add the session-pooler URL for that login as the user environment variable `WORKDAY_DATABASE_URL` through Start → **Edit environment variables for your account** → **New**. Do not set it with a PowerShell command. Keep the role password out of git.
5. Test with `py -3.12 workday_fetch.py --db --workers 1`, then install the scheduled task (`laptop\install_task.ps1`). `run_workday.ps1` always runs `--db` and stops with an error if `WORKDAY_DATABASE_URL` is not set. The task starts via `conhost --headless` and has a 20-minute limit.

After a block, the laptop stops requesting Workday and backs off for at least 30 minutes, doubling consecutive cooldowns up to six hours and honoring longer Retry-After values. Short laptop gaps remain informational skips. If the Supabase row is missing, malformed, or stale beyond the thresholds above, check the laptop log, scheduled task, network, and recent successful Supabase write. If a board fetch fails, that board is skipped; aggregate feeds still cover most postings.

`laptop/run_workday.ps1` retains its ignored `-ResultsDir` parameter for compatibility with already-registered scheduled tasks that may still pass it. `laptop/install_task.ps1` no longer passes the parameter; re-register an older task before removing it.

## Capped boards: individual removal checks

Missing from a capped listing does **not** mean removed. With `--db`, after fetching the boards the laptop reads `public.workday_check_candidates`: a restricted, read-only view exposing only `(board, id)` for currently open, direct Workday jobs. It selects only successfully fetched, truncated boards and excludes every job present in this scan's unfiltered listings. No jobs-table or user-data access is granted to `workday_laptop`; it still writes only `public.workday_results`.

- At most **50 detail requests total per run**, serially, with a **one-second gap**, a 10-second request timeout and no retries or redirects. `--workers` continues to control listing requests, not detail checks.
- A circular ID cursor in ignored local file `laptop/.workday_checks.json` rotates through the backlog. Live and unknown results advance the cursor too, so they cannot starve later IDs. The cursor is saved after probing; if the subsequent results write fails, those IDs are checked again on a later rotation. Deleting the cursor safely restarts the rotation; do not routinely delete it or commit it.
- `live`: HTTP 200 with Workday job detail data. `removed`: Workday JSON **403/S22** (permission denied) or **404/S21** (not found), with a matching `httpStatus`. Bare 403/404, unexpected JSON, redirects, timeouts and server failures are **unknown**, never removal evidence.
- HTTP 429 or an HTML challenge stops further probes and uses the existing persistent exponential backoff, including `Retry-After` (up to six hours). A listing block skips all detail checks. Earlier confirmed results remain usable; unattempted IDs have no removal evidence.
- Per-board `checks` in the existing results JSON report `removed`, `live`, or `unknown`. Results retain schema 1 and the three-hour freshness limit; `fetched_at` now denotes the **start** of the scan. The pipeline closes only explicitly removed IDs from successful capped boards, and a current listing or database sighting newer than the scan takes precedence. No detail HTTP requests run on GitHub.

Uncapped boards still close missing jobs normally. Old laptop results without `checks` keep capped-board jobs open. Direct scans retain their two-page limit and do not run these checks. Raising laptop `max_pages` (up to 10) can still reduce the check backlog, but is no longer required to eventually close removed jobs. Closure may take several successful laptop runs when more than 50 IDs need checking. Previously closed rows are not automatically reopened: the candidate view contains only open jobs.

## Operator steps when this change ships

1. Have the database owner apply **`20261214000400_workday_check_candidates.sql`** after the existing Workday results migration. This adds a view and a SELECT grant, not a new write privilege or password. Do not apply migrations using the restricted laptop login.
2. Deploy/update the **pipeline reader before updating the laptop**: the old reader rejects the new `checks` field. Then update the laptop checkout. No new environment variable, credential rotation, package dependency or scheduled-task reinstall is required.
3. Run `py -3.12 workday_fetch.py --db --workers 1`. Confirm the log includes `Workday detail checks: ...` when a board is capped and `Wrote Workday results to Supabase`. An empty candidate set is valid. A missing-view or permission error means the migration/grant must be fixed; the command does not silently publish an unchecked replacement. No manual cursor file creation is needed.
4. To inspect results without writing the database **or** local cursor/backoff state, use `py -3.12 workday_fetch.py --db --dry-run --workers 1`. This still reads the view and makes public Workday requests. Plain `--dry-run` or `--out` without `--db` only checks listings, since it has no open-ID input.
5. Leave the existing task enabled and review subsequent laptop logs for unknown/blocked checks and successful writes. The extra requests are bounded, but timeouts can lengthen a run; retain the existing 20-minute task limit. Until fresh results are available, capped boards conservatively remain open.

The legacy Discord bot (`internship-watcher-discord`) is a separate application and does not use this pipeline's Supabase Workday results.
