# Windows Workday fetcher

GitHub runners are blocked by Workday's Cloudflare (HTTP 429), so a home Windows laptop fetches Workday and hands the results to the pipeline through Supabase.

## How it works

- `laptop\run_workday.ps1` runs `workday_fetch.py --db`. It fetches every `workday` board in `config.json` and writes the scan to `public.workday_results` through the restricted `workday_laptop` database role (`WORKDAY_DATABASE_URL`) if its fetch timestamp is newer than the stored scan.
- `pipeline.py` reads that row (using its own `DATABASE_URL`) when `config.json` sets `"workday_source": "laptop"`, which it does now. Results older than 3 hours are not used and Workday is skipped quietly; a longer outage shows up as a down source in the health summary.
- Capped boards (those that hit the page cap) are not closed just because a job is missing. The laptop reads open IDs from `public.workday_check_candidates` (migration `20261214000400`), probes at most 50 per run one second apart, and reports each as live, removed or unknown. Only a confirmed removal closes a job. The rotation position lives in `laptop\.workday_checks.json`.
- The laptop needs Python, Git, this public code, and the session-pooler URL for the `workday_laptop` role. It needs no Discord, Notion or watcher secrets. Never commit that URL or password.

The laptop compresses each scan before saving it, because the pipeline downloads it every run. `workday_results.data` holds one `zlib_b64` field with the zlib-compressed, base64-encoded scan. The pipeline checks size, text, schema and freshness after decoding, and still reads rows saved uncompressed. Local `--out` files stay plain JSON.

The pipeline and the laptop both take their code from `main`. When a change alters the stored format, merge it just after a laptop run, so the pipeline runs the new code before the laptop next saves.

Local state files (all git-ignored): `laptop\.workday_backoff.json` (block cooldown), `laptop\.workday_checks.json` (detail-check rotation), `laptop\workday.log*`.

## Setup

1. Install Python 3.12 from python.org (enable the Python launcher) and Git for Windows from git-scm.com. Open PowerShell and check `py -3.12 --version` and `git --version`.
2. Clone the watcher and install its dependencies:
   ```powershell
   git clone https://github.com/Internship-Watcher/internship-watcher.git
   py -3.12 -m pip install -r .\internship-watcher\requirements.txt
   ```
3. Add the session-pooler URL for the restricted `workday_laptop` role as the user environment variable `WORKDAY_DATABASE_URL`. Use Start → **Edit environment variables for your account** → **New**; do not enter the URL in a PowerShell command. The URL has the form `postgresql://workday_laptop.<project-ref>:<password>@<session-pooler-host>:5432/postgres`. Keep the role password private.
4. Set Windows power settings to **never sleep while plugged in** and set closing the lid to **do nothing** on AC. In Dell Power Manager or My Dell, select **Primarily AC Use** for battery charging if available. Keep the laptop plugged in and connected to home Wi-Fi.
5. Test the Supabase write and install the scheduled task (no watcher notification secrets required):
   ```powershell
   cd .\internship-watcher
   py -3.12 workday_fetch.py --dry-run
   py -3.12 workday_fetch.py --db --workers 1
   .\laptop\run_workday.ps1
   .\laptop\install_task.ps1
   ```
   `--db` needs `WORKDAY_DATABASE_URL`; `--workers` takes 1 to 4 (default 3). The task runs every 30 minutes by default. It starts through `conhost --headless` and has a 20-minute limit. After a day or two, if the log shows no 429s or Cloudflare blocks, reinstall with `.\laptop\install_task.ps1 -IntervalMinutes 15`. The allowed interval is 10–60 minutes. A block stops the remaining requests and activates a persistent cooldown; dry runs do not modify that state.

   For a different checkout path, pass `-WatcherDir` to the scripts. Task Scheduler prompts for the Windows account password for running while logged off. Use an account permitted to log on as a batch job.
6. In Task Scheduler, run **InternshipWatcherWorkday** once, inspect Last Run Result and `laptop\workday.log`, and confirm a recent successful Supabase write. Logs rotate at 1 MB with five backups. Run `laptop\uninstall_task.ps1` to remove the task.

Quick connectivity check (a response other than 429/Cloudflare HTML indicates a reachable endpoint; this sends one real search request):
```powershell
Invoke-WebRequest -Method Post -Uri 'https://nvidia.wd5.myworkdayjobs.com/wday/cxs/nvidia/NVIDIAExternalCareerSite/jobs' -ContentType 'application/json' -Body '{"appliedFacets":{},"limit":20,"offset":0,"searchText":"intern"}'
```

## Resource use

Each task runs one short Python process at below-normal priority, typically using tens of MB of RAM and a few hundred KB of network traffic (actual use varies with the boards and results). It should have little noticeable effect on gaming.

## Gaming mode

`run_workday.ps1` checks for VALORANT before each run. If it is running, the fetch uses one company at a time at idle priority (about 1–3 minutes); otherwise it fetches 3 companies in parallel at below-normal priority (well under a minute). Edit `$games` in the script to add other games.

## Installing the task without a stored password

Open PowerShell **as administrator** once (over RDP is fine) and run:

```powershell
cd C:\watcher\internship-watcher
powershell -ExecutionPolicy Bypass -File laptop\install_task.ps1 -NoPassword
```

This registers the task with Windows' S4U logon: it runs every 30 minutes whether or not you are signed in, survives reboots, and stores no password. Add `-Disabled` to register it switched off (for example before the database login exists), then enable it later with `Enable-ScheduledTask InternshipWatcherWorkday`.

No admin rights? Use `-LoggedOnOnly` instead of `-NoPassword`: the task runs while you are signed in (an RDP session closed with **Disconnect** stays signed in) and needs no password or elevation, but after a reboot it waits until you sign in again.

## Missed-run alerts (optional)

Workday is skipped quietly when the laptop stops writing, so add a dead-man's switch:

1. Create a free account at healthchecks.io and add a check with **Period 30 minutes** and **Grace 1 hour**.
2. Copy its ping URL (`https://hc-ping.com/<uuid>`). Anyone with the URL can ping it, so keep it out of the repo.
3. On the laptop, add the user environment variable `WORKDAY_HEALTHCHECK_URL` with that URL (Start → "Edit environment variables for your account" → New).

Each run pings `/start`, then the URL on success or `/fail` on error. healthchecks.io emails you when a run fails or when no ping arrives within period plus grace (laptop off, asleep, signed out, or the task broken). A ping that cannot be sent is logged and never fails the run.

## Debugging

`workday_fetch.py` requires one of `--db`, `--out` or `--dry-run`:

- `--dry-run` fetches and prints the results without writing the database, the local files, the backoff state or the check rotation. Detail checks need a database URL, so `--dry-run` alone skips them (they run only when `--db` is also given).
- `--out <file>` also writes the results to a local JSON file. It combines with `--db` and does not replace it.
- `--workers 1` fetches one company at a time (quiet mode).

## Troubleshooting

- **`WORKDAY_DATABASE_URL is not set`** in `laptop\workday.log`: add the user environment variable (setup step 3). The script also reads the saved user value if the task's environment is stale.
- **`Watcher git pull failed`**: `run_workday.ps1` runs `git pull --ff-only` each time, so local edits or a diverged checkout stop the run.
- **`Workday backoff active until ...` or `Workday block: cooling down`**: Workday returned 429 or a Cloudflare page. Cooldown starts at 30 minutes and doubles per consecutive block up to 6 hours. Delete `laptop\.workday_backoff.json` only if you are sure the block is over.
- **Pipeline skips Workday**: the last write is more than 3 hours old. Check Task Scheduler's Last Run Result, `laptop\workday.log` and the optional healthchecks.io alert below.
- **Detail checks report only `unknown`**: probes return unknown on a 429, an HTML challenge or any reply that is not a recognized Workday live or removed answer, and never close a job. The log line `Workday detail check unknown` gives the HTTP status and Workday error code. A block during checks also triggers the cooldown.
