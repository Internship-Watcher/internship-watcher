# Pipeline + Discord bot report (2026-12-14)

Everything here was read-only. Sources: `gh run list/view` for both repos, the public Supabase REST `jobs` table (6,490 rows), and a clone of the private `internship-watcher-state` repo (2,052 per-run commits). Scratch data is in `$PANE_SCRATCH_DIR` (`w/`, `wl/`, `state/`, `bot/`).

**Not verified:** I hit the GitHub API rate limit (5,000/hr) by pulling logs. I did not read the `watch.yml` log of every bot run. Per-run numbers come from `health.json` history in the state repo instead, which is exact. Which Discord webhook secrets are set is not visible to me.

## TL;DR

1. **`pipeline.yml` is healthy.** In 7 days it had 0 failed runs and a steady 10.0-minute cadence. The only recurring problems are 3 dead boards (xai, cursor, trychroma) and one Workday outage on Dec 10–11.
2. **It is catching jobs.** About 100–400 new jobs a day on weekdays. Nothing has stopped producing except boards that have no internships right now.
3. **The Discord bot is not re-posting old jobs.** It posts genuinely new postings, and there are a lot of them.
   - Posted jobs have a median age of 0.9 days at post time.
   - There was no state reset and no dedup expiry, and the `max_discord_per_run` cap is not binding.
   - The volume comes from three causes: new jobs are fanned out to about 2 channels each, half of all posts have unknown season terms, and about 8% are cross-source duplicates that the fingerprint misses.

## 1. Is `pipeline.yml` healthy?

**Cadence.** The Worker dispatches the workflow and nothing is missed.

| Measure (last 1,000 runs, Dec 7 12:30 → Dec 14 09:00 UTC) | Result |
|---|---|
| Runs started by `workflow_dispatch` (the pinger) | 986 success, 2 never started |
| Runs started by GitHub's `schedule:` | 12 in 7 days (1–2 a day), all success |
| Gap between consecutive runs | median 10.0 min, p90 10.0, max 10.13; no gap over 30 min |
| Daily runs | 144 dispatched + 1–2 scheduled, every full day |
| Failed runs | 0 |
| Duration | median 33 s, p90 48 s, max 520 s |

- GitHub's own cron produced only 1–2 runs a day, so the pinger is what keeps this alive. The "10-minute guarantee" depends entirely on the Worker.
- Two Dec 7 runs (19:20 and 19:30, ids 47900093443 and 47900841441) still show `status: queued` with no conclusion. They are ghost entries from the concurrency group. The bot has one the same way. They are harmless, but I did not cancel them (read-only).
- The Discord bot's `watch.yml` is just as steady: 999 successes, the same ~33 s median, and 1–3 scheduled runs a day.

**Sources that fail.** I read 24 pipeline runs evenly spaced across the week (about one every 7 hours).

- Every one of them failed the same 3 sources with HTTP 404, each time:
  - `boards-api.greenhouse.io/v1/boards/xai/jobs`
  - `api.ashbyhq.com/posting-api/job-board/cursor`
  - `api.ashbyhq.com/posting-api/job-board/trychroma`
- Normal result: `Sources: 316 OK, 3 failed (3 stale); database sync OK`. Those three are the only failures.
- **Workday outage.** In 3 of the 24 sampled runs the line `[warn] Laptop Workday results unavailable: ValueError` appeared. They were Dec 10 12:40, Dec 10 19:20 and Dec 11 01:50.
  - In those runs only 287 sources were OK, and the matching postings dropped from about 2,270 to about 1,480.
  - That is roughly 790 Workday postings missing. Runs on Dec 10 06:00 and Dec 11 08:30 were normal, so the outage is bracketed by those two sampled runs and lasted at most about 26 hours.
  - On Dec 11 ~05:00 UTC, 33 Workday rows were closed in Supabase, and 62 Workday rows closed that day. This is probably the laptop catching up after the outage, but I can't prove that.
  - The pipeline exited 0 and the failure was only a warning, so nothing alerted on it.
- The Workday laptop path works today. 763 open Workday rows have `last_seen` within the last hour. 19 open Workday rows are stale from Nov 26.
- The bot repo already dropped xai and cursor (commit `8ba8d9be`). It still shows trychroma "HTTP 404 for 314.0h".

## 2. Is it catching jobs?

Counts below are rows in Supabase `jobs` by `first_seen` day. `source` is the winning source for a deduplicated job, so attribution leans toward the first source that saw it.

| Day | ashby | greenhouse | lever | jobright | simplify | vanshb03 | workday | total |
|---|---|---|---|---|---|---|---|---|
| 12-01 | 6 | 31 | 2 | 226 | 147 | 90 | 60 | 562 |
| 12-02 | 2 | 4 | 0 | 133 | 93 | 60 | 38 | 330 |
| 12-03 | 2 | 1 | 1 | 247 | 75 | 42 | 40 | 408 |
| 12-04 | 0 | 1 | 2 | 228 | 78 | 27 | 31 | 367 |
| 12-05 | 0 | 0 | 0 | 105 | 52 | 31 | 4 | 192 |
| 12-06 | 0 | 0 | 0 | 71 | 5 | 17 | 3 | 96 |
| 12-07 | 0 | 8 | 0 | 89 | 44 | 28 | 42 | 211 |
| 12-08 | 1 | 7 | 1 | 166 | 114 | 56 | 34 | 379 |
| 12-09 | 6 | 6 | 0 | 66 | 83 | 40 | 44 | 245 |
| 12-10 | 1 | 4 | 1 | 227 | 70 | 40 | 19 | 362 |
| 12-11 | 0 | 4 | 2 | 142 | 105 | 50 | 57 | 360 |
| 12-12 | 2 | 2 | 0 | 91 | 38 | 18 | 2 | 153 |
| 12-13 | 0 | 0 | 0 | 42 | 0 | 24 | 0 | 66 |
| 12-14 (to 09:00) | 0 | 0 | 0 | 3 | 5 | 6 | 1 | 15 |

- Nov 26–30 are bulk seeding (the Nov 26 / Nov 29 board seeds and 805 Workday rows on Nov 30), so they are excluded from the trend.
- **Weekday rate is about 250–400 new jobs a day, and Saturday and Sunday run at about 40% of that.** Nothing has stopped producing. Every source (jobright, simplify, vanshb03, workday) is still producing as of this morning.
- **Direct boards are quiet.** Greenhouse, Lever and Ashby together add about 5–15 a day, and 0 on Dec 13–14. That is plausible for December. 116 of the 158 direct-ATS companies with jobs have had nothing new since Dec 1.
  - Palantir (Lever, 35 jobs) and Point72 haven't added anything since the Nov 26 seed.
  - Coinbase, Astera Labs, Neuralink and others haven't added anything since Nov 29.
- **Workday** adds about 30–60 a day on weekdays and 0–4 on weekends. The weekend is the lowest Workday point in the week, so that is plausible. I can't check `workday_results` freshness (anon can't read the table), so the dip after Dec 11 is the one thing I couldn't tie to real demand.
- **Aggregates never close.** All 2,336 jobright, 1,184 simplify and 694 vanshb03 rows have `closed_at` null, and most have `last_seen` more than 24 hours old (2,127 jobright, 778 simplify, 598 vanshb03). So "open" for aggregate rows really means "ever seen". Only direct boards close jobs (782 open, 455 closed Workday).
- **Duplicates in the site data.** Of 1,791 jobs first seen since Dec 7, 281 company+title groups appear more than once (668 rows). The common pairs are simplify+vanshb03 (97 groups) and jobright+workday (16). Some of these are the same role in different locations, which is legitimate.
- **Dead boards.** xai, cursor and trychroma are listed as failing and counted in the 316/3 figure. xAI's 4 greenhouse rows are open and were last seen Nov 30.

## 3. Why the bot "pings an abundance of jobs"

**Verdict: the postings are real and new. The volume is high because of how many things pass the filters and how many channels each one is sent to. Old jobs are not being re-posted.**

### What I ruled out

- **State reset:** No. `seen.json` has one removal line across 2,052 state commits. It grew from 22.8k ids on the Nov 25 seed to 31.7k. Nothing was ever dropped.
- **Dedup expiry:** Not yet. `dedup_days` is 30, but only the cross-source fingerprints expire. Exact ids persist forever. A re-post needs a new id and an expired fingerprint, and a job already seen under its id can't qualify. The oldest fingerprints date from Nov 14, so the first of them expire today (Dec 14). Watch this, but it has caused nothing so far.
- **A new feed that doesn't dedupe:** vanshb03 is already live and is only about 14% of posts. It is not the source of the volume. Its shortlinks do not dedupe by URL, but the fingerprint catches the usual cases.
- **Season term changes:** I found one filter-digest change. It is the Dec 1 baseline, when `feed_filters` was first recorded. That day, 6,124 ids were quietly seeded and the real posts were 335. The Dec 1 run also had a pending backlog of 58. After that the digest did not change.
- **The 50-per-run cap:** Not binding. `max_discord_per_run` is 50 *messages* per run (one message per job per destination). `pending` was 0 on every day except Dec 1 (peak 58). The biggest single run since then had 32 new jobs.

### Evidence that the posts are fresh

The last 236 posts (Dec 11 09:20 → Dec 14 09:00 UTC) can be dated exactly from the Discord message-id timestamps in `message_map.json`.

- Median age at post time (post time minus `date_posted`) is **0.88 days**, p90 1.71, max 3.9. Only 2 of 220 are older than 3 days, and 0 are older than 7.
- By feed: jobright 78 (33%), vanshb03 71 (30%), simplify 71 (30%), direct boards 16 (7%).
- Posts per day: Dec 11: 105, Dec 12: 84, Dec 13: 34, Dec 14 (so far): 13.

### Where the volume comes from

Per-run new jobs from `health.json` history (`new_jobs`, one count per run, summed by day):

| Day | New jobs | Runs with any new | Biggest single run |
|---|---|---|---|
| 12-02 | 208 | 37 | 30 |
| 12-03 | 209 | 47 | 24 |
| 12-04 | 156 | 39 | 24 |
| 12-05 | 106 | 27 | 29 |
| 12-06 | 45 | 14 | 12 |
| 12-07 | 117 | 38 | 25 |
| 12-08 | 229 | 50 | 32 |
| 12-09 | 130 | 38 | 29 |
| 12-10 | 240 | 48 | 25 |
| 12-11 | 202 | 57 | 27 |
| 12-12 | 84 | 32 | 19 |
| 12-13 | 34 | 12 | 7 |

1. **Channel fan-out (about 2 messages per job).**
   - `destinations()` sends every job to the main or top channel plus every `alert_channel` whose roles match. I replayed that on the 236 recent jobs with the bot's own matcher. 158 jobs match 1 extra channel, 33 match 2, 1 matches 3, and 44 match none, so the average is **1.96 messages per job**.
   - Channel hits: SWE 97, Data 47, ML 25, Hardware 24, Embedded 15, Product 9, Research 8, Quant 2.
   - On the 240-job day (Dec 10) that is about 470 Discord messages. This assumes every alert webhook secret is set. I can't confirm that, and `message_map.json` only records two channel ids, so the extra channels may not be tracked there.
2. **Half the posts have unknown season terms.**
   - 120 of 236 (51%) have no terms. Jobright carries none at all (78 posts), and Simplify's `N/A` (26 posts) is treated as unknown. `keep_unknown_terms` is true, so they all pass.
   - Several are not clearly relevant, for example "Intern I" at Drive Medical, "Entry-Level Autonomous Vehicle Validation Test Engineer Data analyst I", and "Applied Optimization — Computer Science/Computer Engineering Intern" in Fairborn, OH.
3. **Cross-source duplicates the fingerprint misses (about 8% of posts).**
   - 18 company+title groups were posted more than once, covering 40 posts, so 22 posts were redundant. The same job came from two or three feeds.
   - The fingerprint is `sha256(company, title, location, terms)` with every field lowercased and stripped to alphanumerics (`job_utils.py:111`). Two things defeat it:
     - **Terms differ.** In 5 groups the location matches exactly but simplify says `N/A` and vanshb03 says `Summer 2027`: Atlas Copco "Applications Engineer Intern - AI" (Houston, TX), Atlas Copco "Business Intelligence Intern" (Rock Hill, SC), Komatsu "Robotics Intern" (Warrendale, PA), Passive Logic "Embedded Systems Engineer Intern - Wireless Product" (Holladay, UT) and Veradigm "Software Development Intern" (Raleigh, NC; Spring 2027 vs Winter 2027).
     - **Location wording differs.** Tiffany & Co. "Digital Product Analytics Intern" is `NYC` vs `New York, NY`. Eulerity "Web Development Engineer Intern" is `NYC` vs `New York, NY` vs `New York, NY, United States`. Rescale is `Remote in USA` vs `Remote, United States`. Connelly Partners "Data & Analytics Intern" is `Boston, MA, United States` vs `Boston, MA` and was posted three times (jobright 14 Dec 00:10 → simplify → vanshb03 01:20).
   - A few of the 18 groups are legitimately different roles. Northrop Grumman "Software Engineer Intern" is Chantilly, VA vs Melbourne, FL, and Siemens is Troy vs Livonia, MI. Those are real separate postings, so I would not dedupe them.
4. **Catch-up bursts.** The Dec 1 catch-up (335 new jobs and a 58-message backlog) came after the bot ran only 2–4 times a day on Nov 26–30. That is a one-off. Nov 25 had 102 new jobs because of the seed.

### Not the cause

- Discord pings do not use `@` mentions (`allowed_mentions: {"parse": []}`). "Pings" are just messages, which fits the volume story above.
- Workday ids in the bot's `seen.json` (241 on Dec 3, 47 on Dec 7, 46 on Dec 12) are from newly seeded boards. Newly seen board sources are seeded quietly. The bot's own run log shows most Workday boards skipped (hourly throttle or Cloudflare block).

## 4. Recommendations, ranked

1. **Stop sending unknown-term jobs to the main channel (biggest cut, 51% of posts).** Options in order of safety:
   - Keep `keep_unknown_terms` true but route jobright and `N/A` posts to one low-priority channel, or batch them as a digest.
   - Set `keep_unknown_terms: false` for jobright only, or require a 2027 year in the title.
   - Test first: replay the last 3 days of `message_map.json` through the filter and see which real roles it drops.
   - Per the repo's test-first rule, write a failing test that reproduces a duplicate before changing the code.
2. **Fix the cross-source fingerprint (about 8% of posts).**
   - Drop `terms` from the fingerprint (or treat `N/A`/empty as a wildcard).
   - Normalize location: strip `, United States` / `, USA`, map `NYC` → `New York, NY`, and treat any `Remote…` the same.
   - Or dedupe a second time on company + title + state/city within a 3-day window.
   - Keep distinct-location roles (Northrop Chantilly vs Melbourne) as separate posts.
   - The same fix belongs in the website pipeline's dedup, because the site shows the same 281 duplicate groups.
3. **Cut channel fan-out.**
   - Posting every job to the main channel and also to each role channel is about 2× the messages. Consider posting only to role channels, with the main channel getting top-company or top-tier jobs only.
   - First check which `DISCORD_WEBHOOK_*` secrets are actually set. If SWE, DATA and ML are all live, a job titled "Machine Learning Software Intern" can land in three channels.
4. **Monitor the first fingerprint expiries starting today (Dec 14).** Exact ids persist, so I expect no problem. Still, check the next 2–3 days for jobs posted twice across feeds. If they appear, the fix is to stop letting expired fingerprints re-open already-seen ids.
5. **Remove the 3 dead boards from `config.json`** (xai greenhouse, cursor ashby, trychroma ashby). The bot repo already dropped xai and cursor but still carries trychroma, and the failed-source alerting is noisy for no benefit. Re-verify slugs with `verify_boards.py` first if you think any should still exist.
6. **Make a Workday laptop outage visible.**
   - `ValueError` made the pipeline drop about 790 Workday postings for up to 26 hours with a warning only. Add the error type and the age of the last good result to the compact health summary, and alert (for example through the pinger's stale check) when laptop data is older than 3 hours.
   - `WORKDAY_HEALTHCHECK_URL` from the CHANGELOG would cover the laptop side. I did not check whether it is set.
7. **Housekeeping.**
   - Cancel the ghost queued runs from Dec 7 (pipeline 47900093443 and 47900841441; the bot has one too).
   - Add a stale-run alert in the Worker if it doesn't have one for runs stuck `queued`.
   - Mark aggregate rows closed when they leave their feed. Right now "open" counts for jobright, simplify and vanshb03 include jobs that left the feed days ago.
8. **Do not change `max_discord_per_run`.** It isn't limiting anything today, and it is a useful guardrail against another catch-up burst like Dec 1.

## Data notes

- Pipeline run list: 1,000 most recent runs (Dec 7 12:30 → Dec 14 09:00 UTC). Older runs were not pulled.
- "Found N matching, X new" per-run figures for the pipeline come from 24 sampled logs, not all runs.
- Bot per-run figures come from `health.json` at each of 2,052 state commits (exact), plus `message_map.json` (236 posts, last 3 days only).
- Supabase counts are first-seen rows after cross-source dedup. They are not a count of Discord posts.
