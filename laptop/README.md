# Workday laptop

Workday blocks GitHub's servers (HTTP 429), so a Windows laptop at home reads the Workday boards and passes the results to the pipeline through Supabase.

## How it works

1. Every 30 minutes, Task Scheduler runs `laptop\run_workday.ps1`. It pulls the latest code from `main` and runs `workday_fetch.py --db`.
2. The script reads every `workday` board in `config.json` and checks missing jobs (below).
3. It saves the scan to `public.workday_results`, unless a newer scan is already there. It signs in as `workday_laptop`, a restricted database role.
4. `pipeline.py` uses that scan on its next run, because `config.json` sets `"workday_source": "laptop"`. Results older than 3 hours are not used.

A normal run takes about 3 minutes. Windows stops the task after 20.

The laptop compresses each scan before saving it. `workday_results.data` holds one `zlib_b64` field with the zlib-compressed, base64-encoded scan. A scan can be up to 7 MiB before compression and 5 MiB as stored; over that it isn't saved, and Workday stops updating. The pipeline follows the [scan reuse rules](../README.md#how-the-pipeline-works), checks size, text, schema and freshness and still reads rows saved uncompressed. Local `--out` files stay plain JSON.

### Checking missing jobs

A board is **capped** when we can't be sure we read all of it: it has more results than we read, its search came back empty, or it uses `workday_facets` or `workday_searches`. A job missing from a capped board may still be open, so the laptop opens the posting itself.

| | Workday | Jobright | vanshb03 Workday links |
| --- | --- | --- | --- |
| Checks per run | Up to 50 | Up to 20 | Up to 10 |
| Which jobs | Open jobs missing from capped boards | Open jobs missing from the Jobright lists | Open vanshb03 jobs with Workday links |
| Remembers its place in | `laptop\.workday_checks.json` | `laptop\.jobright_checks.json` | `laptop\.workday_link_checks.json` |

Checks run one second apart (Jobright three), and none start later than 14 minutes into a run. Each job is reported as live, removed or unknown. Only a confirmed removal can close it.
If Jobright shows its security check or a rate limit, the laptop stops after that one page and waits 30 minutes. The wait doubles each time it happens again, up to 6 hours, and resets after a full batch gets through.

The vanshb03 link checks run last and skip the run if Workday already blocked it. A Workday block during these checks starts the same cooldown as a board block, and the next run's rotation can continue past the blocked link. The pipeline applies a confirmed removal to the matching vanshb03 URL and holds the listing closed for 14 days from when it records the removal. If the list still says the job is active after that, it can reopen and become eligible for another check.

### Files on the laptop

Git ignores `laptop\.workday_backoff.json` (pause after a block), the three check files above, and `laptop\workday.log*` (1 MB each, five backups).

## Setup

The laptop needs Python, Git, this public code and one database URL. It needs no Discord or GitHub secrets.

1. Install Python 3.12 from python.org (with the Python launcher) and Git for Windows. Check with `py -3.12 --version` and `git --version`.
2. Get the code:
   ```powershell
   git clone https://github.com/Internship-Watcher/internship-watcher.git
   py -3.12 -m pip install -r .\internship-watcher\requirements.txt
   ```
3. Add the user environment variable `WORKDAY_DATABASE_URL` through Start → **Edit environment variables for your account** → **New**. Don't type the URL into PowerShell, and never commit it. Its form is `postgresql://workday_laptop.<project-ref>:<password>@<session-pooler-host>:5432/postgres`.
4. In Windows power settings, set **never sleep while plugged in** and lid close to **do nothing**. In Dell Power Manager or My Dell, choose **Primarily AC Use** if available. Keep the laptop plugged in and online.
5. Test it once, then install the task with one of the commands below:
   ```powershell
   cd .\internship-watcher
   py -3.12 workday_fetch.py --dry-run
   .\laptop\run_workday.ps1
   ```
6. In Task Scheduler, run **InternshipWatcherWorkday** once. Check its Last Run Result and `laptop\workday.log`.

### Installing the task

| Command | Runs when signed out | Survives a restart | Needs |
| --- | --- | --- | --- |
| `install_task.ps1 -NoPassword` | Yes | Yes | PowerShell as administrator, once |
| `install_task.ps1` | Yes | Yes | The Windows account password |
| `install_task.ps1 -LoggedOnOnly` | No | Only after you sign in again | Nothing |

For example, from an administrator PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File laptop\install_task.ps1 -NoPassword
```

- With `-LoggedOnOnly`, a remote desktop session you close with **Disconnect** still counts as signed in.
- `-Disabled` installs the task switched off. Turn it on with `Enable-ScheduledTask InternshipWatcherWorkday`.
- `-WatcherDir` sets a different code folder.
- `laptop\uninstall_task.ps1` removes the task.

## Daily use

**Updates:** the laptop updates itself from `main` at the start of each run. If a change alters what the laptop sends, the pipeline must understand it first. Merge just after a laptop run, so the pipeline runs the new code before the laptop next saves, and see the release's rollout note in `CHANGELOG.md`. A higher size limit needs nothing extra while scans are still under the old one.

**Enable vanshb03 Workday link checks**

1. Apply `20270101000500_workday_link_candidates.sql` after the earlier migrations.
2. Deploy the updated pipeline and verify a successful run.
3. Enable the vanshb03 feed and set `"workday_link_checks": true` in `config.json` on `main`. The laptop picks up the settings on its next run. It omits `link_checks` unless both are on, because the old pipeline rejects any payload containing that key. A job closed by a dead link stays closed for 14 days unless the list corrects the link. Turning the switch off lets the list reopen it on the next run.

Turning the switch off or disabling vanshb03 makes the pipeline ignore published link checks. Holds already recorded expire on their original dates.

**Gaming:** if VALORANT is running, the script reads one company at a time at idle priority. Otherwise it reads three at a time at below-normal priority. Add other games to `$games` in `run_workday.ps1`.

**Alerts:** the alert Worker posts to Discord once the laptop's results are over 3 hours old. healthchecks.io is an optional extra that also emails you when a single run fails:

1. Create a check with **Period 30 minutes** and **Grace 1 hour**.
2. Add its ping URL as the user environment variable `WORKDAY_HEALTHCHECK_URL`. Anyone with the URL can ping it, so keep it out of the repository.

A ping that can't be sent is logged and never fails the run.

## Running it by hand

**Don't test or measure on the production laptop.** Use a development machine, so a Workday block can't stop the live scan.

`workday_fetch.py` needs one of these:

- `--dry-run` reads and prints, and saves nothing. On its own it skips the missing-job checks.
- `--out <file>` saves the results to a local file.
- `--db` saves to Supabase and needs `WORKDAY_DATABASE_URL`.

`--workers` sets how many companies to read at once, from 1 to 4 (default 3).

## Troubleshooting

- **`WORKDAY_DATABASE_URL is not set`:** add the variable (setup step 3).
- **`Watcher git pull failed`:** the laptop's copy has local edits or has drifted from `main`, which stops the run.
- **`Workday backoff active until ...` or `Workday block: cooling down`:** Workday blocked us. The pause starts at 30 minutes and doubles with each block, up to 6 hours. Delete `laptop\.workday_backoff.json` only if you are sure the block is over.
- **The pipeline skips Workday:** the last save is over 3 hours old. Check the task's Last Run Result and `laptop\workday.log`.
- **Checks only say `unknown`:** Workday answered with something we don't recognize, or blocked us. The `Workday detail check unknown` log line has the HTTP status and error code. A block here also starts the pause.
