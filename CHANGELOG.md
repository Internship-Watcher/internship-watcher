# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

1.0.0 is `main` as it stood before the 1.1.0 release; it was never tagged. Record new changes under Unreleased. [`CONTRIBUTING.md`](CONTRIBUTING.md#versions) explains how to pick a version and release it.

## [Unreleased]

## [1.5.0] - 2026-12-31

Rollout: before publishing the release, save the `DISCORD_ANNOUNCE_WEBHOOK` secret in the `announcements` environment.

### Announcement

**New on INTRN:** leave the site open and come back later, and it'll offer to show you any new roles that match your filters. You can also press **Watch search** to get alerts while the tab is open.

### Added

- Publishing a release posts its [announcement](CONTRIBUTING.md#announcements) to Discord, if it has one.

## [1.4.0] - 2026-12-31

Rollout: nothing to apply or deploy by hand.

### Added

- Site: coming back to a feed page that has been open for 10 minutes or more checks for new roles, and offers a button to show them.

### Changed

- Site: a note beside **Watch search** says new roles come in about every 10 minutes and to refresh for the latest. While a search is watched, it says to keep the tab open.

## [1.3.0] - 2026-12-31

Rollout: apply migrations `20261230000100_account_safeguards.sql`, `20261231000100_user_data_controls.sql`, `20270101000200_jobright_feed_dedup.sql`, `20270101000300_feed_changes.sql`, `20270101000400_posting_signals.sql`, `20270101000500_workday_link_candidates.sql`, `20270101000700_board_closing.sql`, `20270101000800_oracle_board_source.sql`, and `20270101000900_alerts.sql` in order between pipeline runs, before this release reaches `main`. Deploy the alert Worker after the first pipeline run. Apply `20270101001000_drop_analytics.sql` once this release is on `main`. It deletes the analytics tables and functions. Apply `20270101001100_new_grad.sql` after it and before enabling new grad collection. Apply `20270101001300_account_limits.sql`, `20270101001400_drop_smartrecruiters.sql`, `20270101001500_tracker_history.sql`, `20270101001600_partial_boards.sql`, and `20270101001700_alert_safety.sql` last. The laptop picks up its changes from `main` by itself. Follow the [job alert rollout](sender/README.md) after the updated pipeline runs and the website deploys.

The vanshb03 link checks are still off. To turn them on, set `"workday_link_checks": true` in `config.json` on `main`. The switch defaults to off, so the laptop omits `link_checks` until the reader is ready. The old pipeline rejects results that contain the new key.

### Added

- The website is hosted on Vercel and deploys from `main`.
- Settings links to the INTRN Discord server, which people must join to get Discord alerts.
- Optional new grad collection from SimplifyJobs, vanshb03, and existing Greenhouse, Lever and Ashby responses. New grad listings have a 14-day intake window and their own feed marker and closure state. Collection is on in `config.json` (the code's default is off), and job alerts stay internship-only.
- Site: a Research tab lists 30 summer 2027 research programs for undergraduates, soonest deadline first, with pay, eligibility and dates.
- Site: `robots.txt` asks search engines to skip filter links and account pages, and asks a few heavy crawlers to stay away, so crawlers don't use up the hosting plan. They can still load the image shown in link previews.
- Site: links no longer load other pages in the background before you open them.
- Site: a starting server gets the day's job list from the CDN instead of Vercel's metered cache.
- Site: a watched search checks for new jobs with one request instead of two.
- Site: filtering the job list takes about a quarter of the processing time it did.
- Site: pages download less code up front, because the sign-in library loads only when it is needed. Other sites can no longer show this one inside their pages.
- 150 more company boards are read directly. Their companies posted tech internships between January and May 2026 or have one open now, so spring openings show up sooner.
- Cybersecurity internships from the [HackedRico/2027-cyber-jobs](https://github.com/HackedRico/2027-cyber-jobs) list (new `hackedrico` config block; 14-day window).
- Technical internships from USAJOBS. Collection runs hourly when the USAJOBS API key and email are configured.
- Settings offers opt-in Discord DMs and phone alerts for new roles that match your preferences, with a delivery schedule and quiet hours.
- Each role in a Discord alert links to its posting. Alerts stop completely if Discord flags the bot as spam, new people are messaged slowly (20 a run), and `#alerts` reports when sending stops or breaks. Apply `20270101001200_alert_retry_kind.sql` after `20270101001100_new_grad.sql`, and deploy the alert Worker to get the new warnings.
- Oracle career boards bring in internships and co-ops from Texas Instruments, Vertiv, Navy Federal, and Nokia. A direct board posting takes precedence over its SimplifyJobs copy when the posting URLs match.
- 95 more company boards are read directly, most of them companies that posted several tech internships last fall, so their next openings show up sooner. The Federal Reserve, Moog, Highmark Health and CoStar Group are read from Workday.
- Internships for Winter, Spring and Summer 2028 are now included, and the season filter lists them.
- Limits are sized for August to October volume, about twice winter's, and tested at three times today's jobs. The site's shared copy of the list is stored about a third smaller at that size.
- New Greenhouse, Lever, and Ashby listings can show pay and sponsorship after the pipeline saves them. The twice-daily full scan covers deferred jobs.
- Site: Terms, Privacy and Credits pages linked from the footer, a line at sign-in agreeing to the terms and confirming you're at least 13, a contact email, a Report a problem link, a "page not found" page, and link previews with a generated image. The new optional `NEXT_PUBLIC_SITE_URL` sets the address used in previews.
- Tracker: **Remove** deletes a role with its notes and history after asking, applied and follow-up dates can be changed or cleared, and a Last activity column is the default sort.
- Settings: a list of hidden roles with Unhide, Disconnect Discord (when Google can still sign you in), and Delete account, which removes the account and everything saved with it.
- Adobe's Workday board is read directly again. On December 29 it listed about 30 internships, and most were missing from the feeds.
- Added 108 Greenhouse, Lever, and Ashby internship boards. Their listings use the role filter for non-top companies.
- Discord `#alerts` warns when the database reaches 250 MB, half of what Supabase's free plan allows.
- The laptop can check up to 10 Workday links from vanshb03 per run. The pipeline holds a listing closed for 14 days after it records a confirmed removal of the same URL, even if the list still marks it active.

### Changed

- An account can hold up to 3,000 tracked jobs, 5,000 hidden roles, 5 MB of notes and its 10,000 newest status changes. One request can change up to 10 tracked jobs or hidden roles. Display names can be up to 200 characters.
- Tracker and Settings offer a retry when Supabase can't be reached to check your session, instead of asking you to sign in again.
- PostgreSQL updates company-board closing checkpoints in place, and the pipeline compresses per-source health before saving it, reducing downloads on each run.
- The non-top company board filter now includes developer, iOS, Android, SRE, forward deployed, gameplay, displays, signal processing, DSP, simulation, and solutions architect titles.
- The website shares the job list across servers and downloads only the jobs that changed. Watched searches check a small public version first, poll less often in background tabs, and check as soon as the tab is visible. Company icons use versioned URLs that browsers can cache for a year. Feed pages and searches reuse session verification.
- The pipeline reuses the laptop's Workday scan until a new scan arrives or the config changes. A scan can now be up to 7 MiB before compression, up from 5.
- The pipeline runs [retention](README.md#job-retention) at most once per day, between 09:00 and 12:00 UTC. It counts jobs that have been closed for 14 days and can delete them (`delete_old_jobs`, off by default).
- HPE is read to 12 pages instead of 10, and Analog Devices to 7 instead of 5.
- A company board that suddenly returns no jobs keeps its open listings for 96 hours, up from 24, so the empty-board alert (72 hours) comes a day before anything closes.
- `verify_boards.py` checks each configured Workday search instead of only the default one.
- Text, buttons and rows are larger across the site, and pages use more of a wide screen.
- Picking a term in the feed keeps roles that list no term, which is most of them. Untick "Include roles with no listed term" to leave them out. A season typed in the search box still matches exactly.
- Your companies starts empty and holds only what you add; the default list still drives the signed-out feed. An existing account keeps the companies it added, not the defaults. The presets are gone, and For you covers every company until you limit it.
- The Grad tab is gone. Internships only for Master's or PhD students no longer show or send alerts, and BS/MS ones stay under Undergrad.
- New grad shows full-time new grad roles when the feed has them, with counts, watched searches, For you and tracker actions. Season filters and preferred seasons apply to internships.
- The pipeline downloads far less from Supabase, to stay within the free plan's 5 GB a month: an estimated 1.5 GB, down from about 7.9. The laptop's results and the short link cache are stored compressed, and list and board jobs are compared inside the database.
- The laptop checks up to 40 missing Jobright listings per run, up from eight, so listings that were taken down close sooner. A slow run checks fewer.
- RTX and HP Inc. are searched twice, once filtered to the intern job type and once as before. In a full scan on December 18 the filter found 75 of 77 RTX roles and all 76 HP roles; the capped default search found 29 and 44.
- Walmart is read to 5 pages instead of 20. Its other internships are in the first three pages; the rest were pharmacy listings.
- The laptop log says why a Workday detail check was inconclusive (HTTP status and Workday error code).

### Fixed

- Tracker and Settings hide your data as soon as you sign out or switch accounts in another tab.
- Sign out affects only this browser, and never signs out a different account from an old tab.
- Settings: an edit made just before leaving or signing out is saved, and so is a role, location or term typed without pressing Enter. Two open tabs no longer undo each other's changes.
- Removing a company or unhiding a role no longer says it worked when the account had changed.
- If the sign-in service stalls, the page offers a retry after about five seconds instead of hanging.
- The Tracker shows new roles and correct counts when it reloads.
- Cancelled or failed Discord linking shows a message in Settings.
- Signing out removes this phone's alerts even if the browser had already dropped its subscription. Privacy says what to do if that can't finish.
- Unsaving a role in the feed removes its history too, so the old history doesn't come back if you save it again. Apply `20270101001500_tracker_history.sql`, which also gives the full job list longer to load in peak season.
- If the step that picks new jobs for alerts fails, the next run retries it, so those jobs still send alerts.
- A company board that suddenly loses most of its jobs now waits four days before closing them, like an empty one, in case it sent only part of its list. Apply `20270101001600_partial_boards.sql`.
- A job open in both the US and Canada is kept, also when the listing just says "US".
- Co-ops written "co op" or with a typographic dash are kept, and "SDE" and "SDET" count as software roles.
- A company posting changed to a city, season or role we don't list closes after a day.
- Workday links that go straight to the application no longer merge different jobs at one company.
- A posting that stops giving a link keeps the last one that worked.
- Jobs under a new SimplifyJobs category name are no longer skipped.
- Job alerts: turning on Discord alerts from an old page no longer uses a newly linked Discord account, and a button in an old message only changes the account it was sent for. Apply `20270101001700_alert_safety.sql`.
- Job alerts: if a phone couldn't be removed when you signed out, it shows no job details and removes itself at the next alert.
- Job alerts: wrong phone alert keys no longer use up alerts unnoticed. The sender keeps them and the alert Worker says what is wrong.
- Job alerts: a new phone alert no longer replaces one you haven't seen, a season only in the title counts, hidden C++ roles stay hidden, and people waiting behind a Discord pause keep their retries.
- Watch search: starting a watch no longer brings back desktop alerts turned off in another tab.
- The laptop stops every board as soon as Workday blocks one, and remembers a Jobright pause even if the run fails.
- Research tab: SIParCS closes at 5 PM MT, not 11:59 PM. Five programs now link to the page that shows their deadline.
- The laptop checks missing Jobright jobs more slowly (20 a run, three seconds apart) and waits longer each time Jobright shows its security check, which had stopped dead Jobright jobs from closing.
- A dead Workday link no longer keeps a vanshb03 job closed for 14 days after the list corrects the link or `workday_link_checks` is turned off.
- More jobs outside the US are dropped when only the city is listed, such as Abu Dhabi, São Paulo, Baku and Toulouse. "Business Developer" and "Visual Display" internships no longer pass as technical.
- `npm run test:feed` works again with the New grad tab and the signed-in account check.
- Technical internships are no longer dropped because the title also says something like "supply chain", "recruiting" or "human resources". Student researcher, student worker and technical summer analyst jobs are kept without the word "intern", and broad employers keep cloud, systems administration, compiler, networking, chip and power engineering roles.
- SimplifyJobs listings filed under a longer category name, such as "Software Engineering", are read again. A category name the pipeline doesn't know no longer hides jobs with a technical title.
- Internships only open to graduate students are no longer collected, and the ones already listed close.
- A job link with an encoded null character in its Greenhouse ID can no longer stop a whole run from saving.
- Job alerts check every copy of a posting for a match, send it once, and use its earliest sighting for the opt-in cutoff.
- Failed Discord DM opens follow retry delays. Discord buttons apply each signed action once. Turn off, Stop, and Pause take precedence over earlier enable requests.
- Phone alert retries respect address changes and removals. Alert previews and phone removal check the account shown in Settings.
- The pipeline can save jobs before the alert columns are installed.
- The optional posting scan stays within the pipeline time budget and can pick up committed jobs after a feed change-log failure.
- The posting scan skips invalid results individually, timestamps board replies, and reports all unchecked jobs for the full scan.
- Pay filters ignore application fees, and sponsorship refusals for interns or this role override general welcomes.
- A server with a cached feed version can recover from yesterday's checkpoint during an outage.
- Job retention rolls back any batch that changes the freshly rebuilt public feed. It retries smaller batches and logs rollbacks and save-lock durations. `delete_old_jobs` stays off by default.
- The laptop pauses Jobright detail checks when Jobright redirects to its security challenge.
- New jobs and closings reach the public feed before uncached short-link lookups begin. If that pass fails, the published feed and health reporting remain available.
- A job listed by both Jobright and another source shows once when the match is certain (about 340 fewer duplicates on December 30). Saving or hiding either copy still counts. If the company already closed the job, Jobright's copy is hidden too.
- Company suggestions in Settings cover every company with an open role. They came from 1,000 jobs at most.
- The feed's Location filter and the locations in Settings treat a state's name and abbreviation alike, so "Texas" and "TX" find the same roles. "CA" also finds Canada, but no longer Chicago.
- `exclude_keywords` now covers "pharmacy pre-grad intern" titles, which had put about 270 Walmart listings on the site.
- Jobs the laptop confirms are still live no longer drop off the site after 45 days, even when that run's Jobright list is incomplete. Jobs our filters now exclude don't get that extension.
- A known job that a feed lists as active again can reopen, whatever its age. New listings still have an age limit.
- A malformed listing or status is skipped and reported instead of crashing a run or reopening a closed job, and the rest of that list still loads.
- An incomplete Jobright list is reported as degraded instead of healthy.
- A short Jobright list no longer counts as a failed read, which used to stop all Jobright closing. A list is complete when it reaches its end marker.
- Closing: a Workday job that returns quickly no longer closes on its old timer, and an older observation can't undo a newer closing. Laptop closings use the scan's time, so a newer scan can always reopen a job.
- Workday listings that answer with the error code `HTTP_404` now close. One failed search, one overlong title or a slow board no longer costs the laptop's whole result, and a job found removed is checked again, using up to half of each run's checks, until the pipeline has closed it.
- Remote SmartRecruiters jobs keep their country, so `exclude_locations` applies to them.
- Titles such as "Software Intern Summer 2026" and "2026 Summer Software Intern" are now read the same way.
- Pay details and short links cover every open job the site shows, not only those first seen in the last 45 days.
- Accounts: a save goes to the account the page shows, an unlinked Discord account is released, the 500-company limit holds for simultaneous requests, and signed-in users no longer have unneeded table rights.
- Search alerts: opening For You no longer clears unread Latest alerts, and pay and sponsorship watches no longer miss matches past the first 100.
- The tracker and the feed agree on whether a job is closed, and an old closed status no longer hides a job seen since.
- The two public feed endpoints reject oversized requests. A filter repeated in the URL gives the same results everywhere.
- Alert Worker: runs stuck waiting for over a day are found, a failed run without a finish time stops sending reminders after a later success, and each check stays within Cloudflare's 50 requests. A short gap in GitHub's run history no longer alerts; three in a row do.

### Removed

- The 37 SmartRecruiters company boards, and descriptions loaded from SmartRecruiters. Its `robots.txt` asks bots like ours to stay out. Jobs that also come from another list stay, with a link to the posting. Once this is on `main` and a pipeline run has finished, apply `20270101001400_drop_smartrecruiters.sql` to remove the leftover listings.
- Site: the `/status` page, its footer link and the `STATUS_JSON_URL` setting. Discord `#alerts` already says what broke. The alert Worker still serves `/status.json`.
- Site: the owner-only `/analytics` page, page-view collection (`/api/collect`) and the `ANALYTICS_SALT` setting. The site no longer records visits, and the privacy page says so.
- The old Discord and email bot code, its tests and its settings (`python watcher.py`, `site_export.py`, `smtp_host`, `smtp_port`, `max_discord_per_run`, `site_export_days`, `follow_up_days`, `profiles`). The bot runs from its own repository, and the pipeline never used this copy. `alert_channels` stays because its role words filter company boards.

## [1.2.0] - 2026-12-28

Rollout: between pipeline runs, apply migrations `20261218000100_jobright_check_candidates.sql`, `20261219000000_smartrecruiters_board_source.sql` and `20261228000100_smartrecruiters_identities.sql`, in that order, before this reaches `main`. Remove `source-doctor.yml` from the alert Worker's live `TARGETS` before the merge, and deploy the Worker after the first pipeline run. No new secret.

### Added

- Pipeline health tracks sustained empty job sources before filtering and records 24-hour open-job highs for each source group.
- Discord `#alerts` reports company boards empty for 72 hours, SimplifyJobs or vanshb03 empty for 5 hours, and source groups whose open jobs fall by more than half from a 24-hour high of at least 50. A laptop outage pauses both new Workday checks.
- Jobright's Product Management internship list. The site shows matching roles under PM.
- SmartRecruiters internship and co-op searches read up to 10 pages per search. Boards with results beyond the cap or zero results across both searches are protected from closure by absence.
- SmartRecruiters boards for AbbVie, CRB, LinkedIn, Lawrence Livermore National Laboratory, NBCUniversal, SAP and Wellmark.
- `exclude_locations` now also lists Czechia, Bulgaria, Hungary, Portugal, Vietnam, Indonesia and Thailand. Locations that name a US state or the USA are still kept.
- Migration `20261219000000_smartrecruiters_board_source.sql` gives SmartRecruiters postings direct-board priority in the feed snapshot. Apply it before or with this release.

- 76 company boards with US tech internships the site was missing: Addepar, AiDash, Antares, Appian, Arcesium, Arista Networks, Astro Mechanica, Atalanta, Bedrock Robotics, Bestow, Biohub, Bobyard, Clera, Cowboy Space, Cypherpunk Technologies, Cyvl, Datacor, Dynamic Catholic, Ekimetrics, Engramme, Firework, Flagship Pioneering, Formlabs, FUTO, Geneva Trading, Genmd, Hasbro, HeartFlow, Heron Power, Human Computer Lab, InfiniteQuant, Integra FEC, Intuitive, Judi Health, Keenfinity, Kitware, Matic Robots, N1, Neptune Medical, Nexus One, OpenSesame, OpusClip, Overview Energy, Pangram Labs, Panther Life Sciences, Parallel, Parspec, Peak Energy, Plot Technologies, Pluralis Research, Powertown, Protagonist, Qumulo, Relling, Resultant, Resurgent Industries, Rhoda AI, RoboForce, Rosaic Labs, Seven Research, SingleStore, SiTime, Smartsheet, Solidigm, SoloPulse, Subtotal, Tacit, Talos, Tevora, Trace, Two Six Technologies, USAFacts, Voloridge Investment Management, Voyager Technologies, Western Digital and Workshop.
- Workday boards for Leidos and Radiance Technologies, read by the laptop.
- Company boards for Raft, Base Power, Emerson Collective, Quest Analytics, Trace3, Reflect Orbital, iCapital, QuEra Computing, Austin Sensing Company, Starfish Space, HP IQ, Xcimer Energy, Contoro Robotics and Kira (each has US tech internships missing from SimplifyJobs, vanshb03 and Jobright).

- Company boards for Collaborative Robotics, Legend Biotech, REGENT, Minitab, Fanatics Collectibles, MORSE Corp, Planet Labs, Galaxy Digital, Samsung Semiconductor, TerraPower and Tanium (each has US tech internships missing from all three feeds).
- Workday boards can set `workday_facets` to filter search results by facet ID and value IDs.
- Workday boards can set `workday_searches`: up to five searches, each with search text and optional facets (not combined with board-level `workday_facets`). The collector combines results by job path and applies the configured page cap to each search.
- Migration `20261218000100_jobright_check_candidates.sql` grants the laptop read access to open Jobright IDs absent from complete feed snapshots for at least a day.
- The laptop checks up to eight missing Jobright listings per run and reports their status in the Workday handoff.
- Add deterministic PR checks: `ruff` (`F`, `E9`), `pyright` (basic mode, non-blocking in CI), `gitleaks` (blocking with narrow allowlists), `.pre-commit-config.yaml`, `requirements-dev.txt`, and a `lint` job in `.github/workflows/test.yml`.

### Changed

- The feed groups repeated titles from the same company into one role, with a link and tracker actions for each opening. Openings in the same place collapse to the newest, and titles that differ only by Engineer/Engineering, Jr./Junior or Sr./Senior count as the same role. Counts, For You, and search watches use grouped roles.
- The season filter also reads seasons written in job titles, so "Summer 2027" finds roles whose source has no season tag. Top companies, company links and counts treat names such as "Trimble" and "Trimble Inc." as one company, and titles no longer include "Job Details" page text.

- The pipeline checks 24 company boards at once instead of 16, to offset the added boards.
- Workday boards can set `max_pages` up to 20 on both the direct and laptop fetch paths.
- Every Workday board now requires at least 24 hours of confirmed absence before closing a missing job, like other company boards. A Workday search that returns no jobs no longer counts as a complete scan, so an empty result closes a job only after a laptop detail check confirms removal.
- After a complete Jobright scan, the pipeline can close listings absent for at least a day when the detail page confirms removal. Release the pipeline reader to `main` and apply the candidate-view migration before running the updated laptop collector.
- Block many more locations outside the US, including three-letter country codes such as `SGP`, and military-only SkillBridge postings. Roles that also list a US location stay. "NYC" and "SF" now count as US locations, so roles like "London, UK, NYC" are no longer dropped.

### Removed

- The unused Source Doctor workflow (`source-doctor.yml`). Nothing in this repository triggered it, and it was switched off; the legacy Discord bot repository keeps its own copy. Before this reaches `main`, remove its entry from the alert Worker’s live `TARGETS`, or the Worker will report a workflow it can’t check.

### Fixed

- SmartRecruiters boards with changing page totals or fewer unique postings than reported no longer count as complete scans for closure.
- SmartRecruiters posting IDs outside 1–32 ASCII digits are rejected as a board schema error before jobs reach the database.
- A Workday job that moves to a new location stays visible when its old listing closes.
- The same job listed by two sources with links that differ only by `www.` or an end slash now appears once. Links and saved jobs are unchanged.
- Removed Deel’s Ashby board (`deel`), which has returned HTTP 404 since Dec 21, 2026; no replacement board was found.
- Workday rate-limit handling and the Worker’s laptop-outage grouping match the URL host (`*.myworkdayjobs.com`) instead of a substring, so a lookalike URL is not treated as Workday.
- Missing jobs on Workday boards with custom facets or searches require laptop detail confirmation before closing.
- The laptop stops starting optional Workday and Jobright detail probes after 14 minutes of collection and publishes the results it has.
- Apply `20261228000100_smartrecruiters_identities.sql` before releasing SmartRecruiters boards. It migrates existing feed copies and recommendation dismissals to the board identity while preserving jobs and tracker history.
- The laptop warns and skips the affected detail checks when `.jobright_checks.json` or `.workday_checks.json` is unreadable or invalid, while Workday collection and publishing continue.
- Workday absence grace uses distinct laptop scan times. Capped listings, live detail checks, and sightings committed before a checkpoint failure reset pending absences. Empty laptop results count as capped even when older collectors marked them complete.
- Jobright detail-closure errors allow the pipeline to continue only after the savepoint leaves the outer transaction active.
- Browser search watches saved in v1.1.0 upgrade opening IDs to grouped role IDs on the first check that can resolve them.
- Fresh Jobright checks that confirm a listing is live restart its 30-day absence wait.
- A Workday board whose total grows while it is being read no longer counts as a complete scan for closure.
- The laptop run fails visibly when its results are not saved, because a newer scan is stored or its clock is more than five minutes ahead.
- Shield AI’s board moved from Lever (`shieldai`, now empty) to Ashby (`shield`).
- Workday detail-candidate read errors no longer interrupt laptop collection. Invalid stored candidates are skipped with a warning while other checks continue.
- The laptop handoff keeps the newest scan and treats a board as capped when its reported total exceeds the jobs supplied.
- Still-listed feed jobs keep a current last-seen time, so the site’s 45-day window does not drop them.
- Exclude pharmacy intern and pharmacy grad intern listings while retaining technical roles in pharmacy.

## [1.1.0] - 2026-12-18

Rollout: apply migrations `20261214000500_vansh_feed_dedup.sql` and `20261215000100_site_analytics.sql`, then `20261218000000_feed_snapshot.sql` immediately before this reaches `main`. No new config key or secret.

### Added

- Job data checks: the pipeline's health summary now carries open jobs (site window), a rolling 24 h maximum, the newest first-seen time and the website postings snapshot time. The alert Worker posts **Job data** incidents to Discord `#alerts` when open jobs are 0 or fall by more than half in 24 h, nothing new is first seen in 24 h, or the postings snapshot is over 36 h old. Failed reads are reported as unknown and never fail the run. No migration or new secret. Deploy the pipeline before the Worker.
- Site: the tracker marks saved roles whose posting has closed with a "Posting closed" badge (the link still works), adds an All / Open / Closed postings filter, and the CSV export gains a `postingClosed` column.
- Add privacy-conscious page-view collection and owner-only site and product analytics.
- Site: public `/status` page (reads the pinger's `status.json`, or `STATUS_JSON_URL`; calm fallback when unavailable) and owner-only `/analytics` page (traffic cards with change vs the previous window, bar chart, tabbed breakdowns, hour/weekday heatmap, product metrics) with a footer link to Status. `/analytics` needs the analytics migration and owner rows in `site_owners`.
- The pinger exposes a public, safe status feed, dispatches website postings every 12 hours, and labels recovery alerts as resolved.
- Close Jobright listings after 30 days absent from complete rolling-window snapshots; configure the delay with `jobright.missing_grace_days`. Invalid or unexpectedly small snapshots cannot trigger closure, and reappearance resets the timer.
- Resolve vanshb03 shortlinks to canonical job identities with a bounded, paced HEAD/GET resolver and a durable private `state_docs` cache. Backfill the website’s 45-day window without changing IDs, history, timestamps, or closure state; failures retain the existing conservative fuzzy fallback. The feed view aggregates identity/group metadata once instead of rescanning it per output row. Apply `20261214000500_vansh_feed_dedup.sql` after the existing migrations for that fallback; no new table, dependency, or secret is required.
- Database: migration `20261218000000_feed_snapshot.sql` adds the `feed_jobs_snapshot` materialized view, `refresh_feed_snapshot()` and `save_job()`, and turns `feed_jobs` into a view over the snapshot (new columns `last_seen`, `member_identities`). Apply it immediately before this code reaches `main`, after confirming the pipeline's `DATABASE_URL` role can execute `public.refresh_feed_snapshot()`. No new config key or secret.

### Changed

- Analytics counts open feed jobs by last sighting, matching the website’s 45-day window. New discoveries still use the first sighting.
- Site: the feed includes roles first seen more than 45 days ago that are still open (the default window uses the last time an open copy was seen; "posted within" filters, new-job counts and first-seen labels still use the first sighting), stays newest-first across pages, and loads from a snapshot built once per pipeline run instead of regrouping all history on every request.
- Pipeline: feed closures and their replacement listings commit in one transaction; the public feed snapshot is refreshed after every run that wrote to the database (a failed refresh fails the run); the job-data alert counts the same open roles the site shows.
- Quarantine malformed listings without interrupting healthy sources.
- Site: declare `@eslint/eslintrc` as a dev dependency (the ESLint config imports it directly; it was only available transitively).
- Pinger: Discord `#alerts` messages read plainly: friendly names (Pipeline, Website postings refresh, Discord bot (legacy), Job sources, Alert Worker config), plain-English reasons, and `🔴 Problem:` / `⏰ Still failing:` / `✅ Resolved:` prefixes with how long a problem has lasted. Run links, embed suppression, the 1950-character cap and `/status.json` are unchanged; alerts queued before the update still deliver.
- Reduce database round trips when confirming missing company-board jobs by batching board closure operations.
- Exclude configured non-tech job titles across sources, close existing matches through source-specific rules, and avoid assigning a tech category to titles without a technical signal.
- Company-board jobs now close only after a second successful scan confirms they have been missing for at least 24 hours.
- Site: the search watch now backs off on HTTP 429 (honoring `Retry-After`, bounded to 5 s–10 min) instead of retrying right away or showing an error; job details hide "First seen" when the date is missing or invalid instead of throwing.
- Docs: `laptop/README.md` now explains the Supabase-only Workday path (data flow, detail checks, debugging flags, troubleshooting).
- The alert Worker supports an optional independent healthchecks.io heartbeat for missed ticks, Worker crashes and failed alert delivery.

### Fixed

- Site: a vansh shortlink and a board listing count as one role only when each was live within 30 days of the other's first sighting, so an old match no longer hides a new opening or gives it an old date.
- Site: tracker entries follow a role across its copies. A role saved under its shortlink stays saved after it merges with the board listing, saving from two tabs reuses the existing entry and shows its stored status, and recommendations skip roles already tracked.
- Pinger: verify missing stuck run attempts before resolving their alerts.
- Pinger: use the latest successful completion for status, freshness and recovery.
- Pinger: cancel an undelivered recovery when the incident recurs.
- Count explicit inactive feed listings when checking snapshot coverage.
- Prevent incomplete Workday results from closing absent jobs.
- Restore a database feed test hidden by a duplicate method name.
- Fix: tracker history no longer drops events when a page of roles has more than 500 of them; events are read in pages ordered by time then ID.
- Fix: `/api/collect` is limited per client address (Vercel `x-forwarded-for` first hop, then `x-real-ip`; 120 requests a minute per server instance) before the body is parsed or Supabase is called, answers 429 when over quota and 413 for bodies over 2 KB. The SQL per-visitor guard is unchanged. The limiter is per instance, not a global quota.
- Fix: analytics records only known page templates (`/`, `/tracker`, `/settings`, `/status`, `/analytics`, `/login`); any other path is stored as `/other`, so emails or tokens in a URL path are never persisted.
- Fix: unsaving a role from the feed no longer deletes tracker notes or application details. The delete only runs for the exact row version the feed saw and only while the row has no notes, applied date or follow-up date; otherwise it is refused with a message to remove the role from the tracker.
- Fix: tracker posting status and filters consider all copies of the same job identity.
- Fix: public status shows a stuck older run as degraded ("Run exceeded its deadline") and orders the last outcome by completion; analytics no longer counts the site as its own referrer and shows session metrics as no data for a window with no visits.
- Correct analytics bounce rates, inactivity sessions and deduplicated 45-day open feed totals. Label visitor-days and raw discoveries explicitly. Require a server-only analytics writer. Refresh visible status tabs and preserve the last completed result during normal workflow queues.
- Fix: analytics charts keep quiet hours and days as zero bars in time order.
- Fix job-data alerts so zero, an unavailable maximum, or an aged-out peak cannot falsely resolve a drop; recovery requires two verified checks against the retained reference. Malformed hourly history is discarded safely, and the website workflow is named **Website checks**.
- Fix: companies marked `"top": false` no longer leak into the default top-company list (and the site export's `top` flag) when they also match `simplify.company_keywords` (e.g. Rockwell Automation, Motorola, Sierra Nevada). Coverage is unchanged: their postings are still collected.

### Removed

- The `planning-docs` CI guard: `.gitignore` now keeps every top-level `*_docs/` folder untracked.

## [1.0.0]

- Retired Notion tracker sync, pin prompts and applied-link collection. Legacy delivery queues skip retired destinations without replaying successful alerts. Historical records and Notion employer listings are unchanged.
- Discord alerts are compact: links no longer expand into GitHub preview cards, and the internal event ID line is gone (still kept in the Worker's state for deduplication).

- Removed the legacy bot's unused `state_snapshot.py` and `trim_health_noise.py` (and their tests); nothing in the pipeline used them. `HANDOFF.md` now keeps only the current release handoff and useful commands; its Nov 29 historical notes moved to the developer's working docs.

- Branch model documented in `CLAUDE.md` and `README.md`: `main` (production) ← `dev` ← `sai-dev` / `avy-dev` ← feature branches. Avy's planning docs (`dbplan.md`, `findings.md`, `todo.md`, `IMPROVEMENTS.md`, `docs/next-steps.md`) moved to `avy_docs/` on `avy-dev`; references now point there.

- Removed `sai_docs/` from main: they are Sai's working docs and live on the `sai-dev` branch only. The folder is gitignored so it can't come back into main through another branch.

- Keep the original discovery date across all copies of a listing, even after its earliest feed copy closes.

- Capped Workday boards now close missing jobs only after the laptop confirms removal through an individual detail check; live jobs, 429s and ambiguous failures remain open. Checks rotate across at most 50 open IDs per run with one-second gaps and existing block backoff. Apply `20261214000400_workday_check_candidates.sql` to grant the restricted laptop role read-only access to open Workday IDs; update the pipeline before the laptop (steps in `sai_docs/09-workday-laptop.md` on the [`sai-dev` branch](https://github.com/Internship-Watcher/internship-watcher/tree/sai-dev/sai_docs) (Sai's working docs, not on main)). Uncapped boards are unchanged.

- Late backup schedules log warnings while dispatched workflows are healthy. Ignore only three confirmed stuck GitHub queue records, not later attempts.
- Worker monitoring now confirms problems on the next tick, persists incidents/outbox in an `INCIDENTS` SQLite Durable Object, retries failed Discord delivery, deduplicates incidents, reminds hourly and sends one confirmed all-clear. It catches failed/cancelled runs hidden by newer successes, stuck queues/runs, disabled workflows, missing schedules, API failures and unknown timestamps. Website/test/source-doctor workflows are monitor-only defaults. Owner provisioning and a sufficient Worker subrequest budget are required.
- Pipeline source health can be sent to authenticated Worker `POST /health` using `PIPELINE_HEALTH_URL` and `PIPELINE_HEALTH_TOKEN` (optional for local runs). Individual failed/blocked sources alert after five hours; stale/missing laptop Workday results alert after next-tick confirmation without the additional 12-hour Supabase grace. Missing/stale health is explicit and never clears existing outages; no database credentials or private health artifacts are exposed. See `internship-pinger/README.md` for rollout.
- The alert Worker supports an optional independent healthchecks.io heartbeat for missed ticks, failed checks and failed alert delivery.

- Board and feed fetches now honor `Retry-After` (capped at 30 seconds) on HTTP 429 and 503 instead of retrying after a fixed 1–2 seconds.
- The repository moved to `Internship-Watcher/internship-watcher`. The alert Worker's default targets, its README, the laptop setup steps and `CLAUDE.md` now use the new name. GitHub redirects the old name for web and git but not for workflow dispatches, so a deployed Worker must also have its `TARGETS` updated.
- Search watches page through new matches without replaying old ones and clear read alerts for any posted window.

- Monitor the twice-daily website postings refresh for failures and 14-hour staleness, and correct the production rollout order.
- Remove duplicate Cursor defaults, and match company keywords case-insensitively so mixed-case keywords such as "Anysphere" route jobs to the top channel.

- Detect the local time zone without refreshing the feed, so a first-visit filter click is not lost.
- Empty Latest searches suggest the shortest wider time window or another degree level with matches, preserving other filters and showing counts.
- State-name searches recognize two-word US states and compact city/state pairs, and no longer mistake “Canada” for a CA suffix.
- Watch one Latest search on this device for new matches in the open feed tab, with optional desktop notifications.
- Search matches role abbreviations as whole terms and understands NYC and SF. The result summary explains expansions and lets users clear just the query.
- `npm run verify:postings` reports the first snapshot expiry and exits with code 2 when 12 hours or less remain.

- Fixed the full-row job link intercepting “Not interested” clicks. Browser checks now exercise dismissal, refill and undo on mobile and desktop.
- Production posting refresh verifies the published snapshot via the public site API against all three generated files. `npm run verify:postings` checks freshness independently.

- Job details support Jobright summaries, SmartRecruiters and dotted Ashby board names. Individual Jobright and SmartRecruiters pages are requested only when opened, not indexed in bulk.
- For you now supports account-specific “Not interested” and undo without changing tracker history. Apply `20261213000100_recommendation_dismissals.sql` to enable it.
- The site bundles Inter and JetBrains Mono from npm instead of requesting Google Fonts during production builds.

- Website CI now checks tests, lint, TypeScript and production builds without account credentials. A separate best-effort scheduled workflow publishes public posting metadata to Supabase for immutable deployments. Apply `20261213000000_posting_snapshot.sql`, seed on `main`, then enable `POSTING_INDEX_SOURCE=supabase`. Local files remain the default.

- Tracker filters and sorting now apply before pagination. CSV exports include all matching applications, not just loaded rows. Status and note edits reject stale versions instead of overwriting newer changes.

- Website redesign (INTRN). A dark-first, dense feed: degree tabs (undergrad / grad), a filter bar (search, category, posted-within, term, location, your companies), a "your companies" digest, time-grouped rows with a since-your-last-visit divider, inline Save / Applied and ★, and Load more (50 at a time). Also a restyled tracker (status chips, sortable table, history popover, CSV export), single-page auto-saving settings with chip pickers and company presets, a new login card, a persistent light / dark toggle, and a mobile bottom tab bar. Degree level and category are inferred from titles until the database has columns for them. See [site setup](site/README.md).
- Workday scans no longer close unseen jobs when a board hits its page cap; fetched jobs still update. Capped boards require individual laptop removal checks before closing missing jobs; raising laptop `max_pages` can reduce that backlog. Direct scans retain their two-page limit. Legacy laptop results without completeness metadata defer closures until a fresh scan.
- Close explicitly inactive SimplifyJobs and vanshb03 listings on a valid snapshot. Missing IDs require confirmation at least 24 hours later; reappearing IDs reset the timer. Skip malformed or unexpectedly small snapshots. Jobright's rolling recent window is excluded because older jobs can disappear while still open. Closed feed copies no longer hide other open copies; direct-board closures remain authoritative.

- Laptop Workday results that remain unavailable for 12 hours after their three-hour freshness window (or missing/invalid for 12 hours) now appear as a nonfatal down source in the Supabase health summary. The pipeline does not open GitHub source-down issues. The laptop runner keeps its ignored `-ResultsDir` compatibility parameter for already-registered tasks; the installer no longer passes it.
- The website feed shows each job once and hides closed jobs. A new `public.feed_jobs` view keeps one row per job identity (preferring the direct-board row, dated when the job was first seen anywhere, with season terms merged from every copy) and drops identities closed on their direct board; the main feed and `top_jobs` read it. Needs migration `20261130000000_feed_dedup.sql`.
- Removed the git results-repository Workday handoff (`workday_fetch.py --push`, the `WORKDAY_RESULTS` file override and `run_workday.ps1`'s git fallback); Supabase is the only laptop path. `--out` and `--dry-run` remain for debugging, and `-ResultsDir` is accepted but ignored so already-installed tasks keep starting. Removed the unused `norm_key()` helper. Docs now describe Supabase as the only Workday path, and `sai_docs` written for the legacy bot are marked historical.
- The `internship-pinger` Worker now dispatches and monitors several workflows: by default this repo's `pipeline.yml` and the Discord bot's `watch.yml`. It is configurable with `TARGETS` (`owner/repo:workflow.yml`, comma-separated) and falls back to the old `REPO` behaviour. This replaces GitHub's best-effort cron, which was running the pipeline only every 6–9 hours.
- Optional laptop dead-man's switch: when the user environment variable `WORKDAY_HEALTHCHECK_URL` holds a healthchecks.io ping URL, `laptop/run_workday.ps1` pings start, success and failure, so missed or failed Workday runs send an alert.
- Fixed `laptop/run_workday.ps1` on Windows PowerShell 5.1: `--db` was passed to Python as single characters, and any stderr line from `git pull` or Python aborted the run. Native commands are now judged by exit code. The scheduled task's time limit is 20 minutes (a one-worker gaming-mode run takes about 8), and on Windows 10 21H2+/11 it starts through `conhost --headless` so no console window steals focus from a full-screen game.
- Laptop Workday results tolerate 5 minutes of clock skew, ignore boards no longer in `config.json`, reject URLs with whitespace or control characters and oversized titles/locations, and require TLS to remote databases. `workday_results.data` is capped at 5 MB in the database, and a server `Retry-After` is capped at 6 hours.
- Direct Workday scans stop after 40 relevance-ranked results and run at most hourly; Cloudflare blocks skip the remaining Workday boards without raising source-down alerts.
- Added an optional Windows laptop fetcher and private-repository handoff for Workday, with validation, freshness checks, and setup documentation.
- Added 94 verified direct company boards (79 Greenhouse/Lever/Ashby, 15 Workday) and 20 TOP-routing company keywords from the 120-day internship coverage review; Workday coverage now uses the 20-board cap.
- Tech-adjacent roles are kept: SimplifyJobs `Product` is included, and `sales`/`marketing` are no longer excluded (so PM, technical marketing and sales-engineering internships arrive). `Fall 2027` was added to `terms`.
- Quiet re-seeding now also covers direct company boards: when global filters or alert-channel roles change, already-open board postings are recorded silently. A fresh install with no completed scan delivers normally.
- Workday boards are kept only where the laptop finds internships missing from the aggregate feeds (measured 2026-11-25). Removed Salesforce, Adobe, Blue Origin, Disney, Johnson & Johnson, Micron, Leidos and Xcel Energy (feeds already cover them); added Hewlett Packard Enterprise, KLA, Rockwell Automation, AeroVironment and Motorola Solutions. 17 Workday boards.
- Workday postings now share one identity across feeds and the board (company site plus job slug), so a posting first alerted from SimplifyJobs or vanshb03 is not re-alerted when the Workday board sees it.
- Removed `internal` from `exclude_keywords`: it dropped real roles such as "Software Engineer Intern, Internal Apps" and was unnecessary because keyword matching is whole-word.
- Mechanical engineering internships are no longer excluded (they route to the hardware channel); `human resources` is now excluded.
- Alert channels: SWE adds security/cybersecurity, ML adds perception/autonomy, Embedded adds robotics/controls/mechatronics, Hardware adds mechanical/systems engineering/integration and test/reliability, and a new Product channel (`DISCORD_WEBHOOK_PRODUCT`, SimplifyJobs Product plus PM/TPM titles). The website gains a Product role chip.
- The laptop Workday fetcher runs up to 3 companies in parallel (`--workers`, 1–4) with staggered starts; `run_workday.ps1` switches to one company at a time at idle priority while VALORANT is running.
- Adapted to the Supabase pipeline: `db.sync_default_top_companies` skips `"top": false` boards, and `pipeline.py` keeps the Workday `skipped`/`last_attempt`/`retry_at` health fields so the hourly throttle works. Removed the static `web/` draft in favour of `site/`.
- Laptop Workday results can go to Supabase: new `public.workday_results` table and restricted `workday_laptop` login (migration `20261129000000`), `workday_fetch.py --db`, and `"workday_source": "laptop"` in `config.json` makes `pipeline.py` read them (fresh within 3 hours, otherwise Workday is skipped quietly). The git results repo remains as an alternative.
- Workday deep review (2026-11-29): checked 124 Workday companies (TOP list, well-known tech/hardware/defense/fintech recruiters, and any with 10+ relevant postings a year) against the feeds from a home network. Added 12 with US internships the feeds miss: ASML, Applied Materials, Analog Devices, HP Inc., Walmart, The Aerospace Corporation, Entegris, Nissan, Allegion, Schweitzer Engineering Laboratories, Sierra Nevada Corporation and Vanguard (29 Workday boards). `max_pages` 10 for boards with relevant postings ranked past #100 (NVIDIA, RTX, Marvell, Northrop Grumman, GE Vernova, ASML, Applied Materials, Sierra Nevada).
- `laptop/install_task.ps1` gains `-NoPassword` (S4U logon: runs signed out without storing a password; needs an elevated PowerShell) and `-Disabled`. `run_workday.ps1` reads `WORKDAY_DATABASE_URL` from the saved user variable if the task environment lacks it.
- Role keywords broadened so non-top boards stop dropping real engineering internships (about 300 titles in the 2026-11-25 snapshot): Hardware adds avionics, propulsion, aerospace, GNC/guidance/navigation, flight, test engineering, integration, payload, structures, loads, materials, process engineering, additive, nuclear, satellite/spacecraft and similar; SWE adds IT/cyber, programming, automation, database, UX/user experience and QA.
- Hardware role keywords scoped to CPEN/CS/EE: keeps avionics, GNC/guidance/navigation, flight software, test engineering, integration, satellite/spacecraft and controls; drops mechanical/aero-only words (propulsion, structures, loads, aerodynamics, materials, process/additive, nuclear, mechanisms, payload, manufacturing). `mechanical` is excluded again.
- Company entries accept `"top": false`: the board is read directly but posts to the main channel and keeps only titles matching an alert-channel role. Most newly added boards use it.
- `jobs.json` entries gain a `roles` array (`SWE`, `Data`, `ML/AI`, `Research`, `Embedded`, `Hardware`, `Quant`) derived from `alert_channels` with the watcher's channel matching. The page infers roles from titles when the field is missing.

- Added a paginated Workday source and verifier support; configured the verified NVIDIA, Salesforce, Adobe, Blue Origin, and Boston Dynamics boards.

### Added
- Laptop Workday scans default to five pages, allow per-board `max_pages` from 1–10 (NVIDIA uses 10), and persist an escalating cooldown after blocks. The Windows task defaults to every 30 minutes and supports 10–60 minutes.
- Direct boards for Rivian, Applied Intuition, Sentry, Zscaler, Chicago Trading Co. (three boards), and XTX Markets.
- Public-safe `jobs.json` export for globally matching internships, with 45-day retention, bounded size, and a fictional front-end sample.
- Static read-only internship browser in `web/` (search, company/term/location/new/top filters, newest-first sort) with fictional `sample-jobs.json`. Hosting and live data publishing wait on the owner.
- `alert_channels`: shared Discord channels matched on `roles`, `exclude_roles`, `companies`, `locations`, `terms`, `categories`. Shipped role channels: `swe`, `data`, `research`, `ml`, `embedded`, `hardware`, `quant` (silent until their webhooks exist). Channels must set at least one include filter.
- `vanshb03` aggregate feed (`vanshb03` config block; 3-day window).
- `simplify.include_categories`, `category_exclude`, `category_roles`: pull whole SimplifyJobs categories (Hardware, Quant).
- 28 company boards (hardware, quant, startups) and the `Summer2027-Internships` Simplify path.
- `discover_boards.py`: read-only board finder (`--names`, `--yc`, `--industry`).
- `net_safety.py`: public-IP, redirect-checked, size-capped fetching for applied links.
- `trim_health_noise.py`: skips `health.json`-only state commits.
- `allowed_user_ids` allowlist and per-message and per-run caps for applied-link intake.
- `max_delivery_attempts` (default 20) and a `dead` ledger for parked deliveries.
- ETag conditional requests for the SimplifyJobs feed.
- Dependabot for pip and GitHub Actions; `requests` pinned.
- `sai_docs/`: context, security audit, optimizations, scraper guide, todo, owner checkout (now kept on the `sai-dev` branch only).
- `state_snapshot.py`: validates and captures immutable, checksummed state generations and restores them safely.

### Changed
- SimplifyJobs now includes Software and AI/ML/Data categories. Aggregate feed filter changes quietly seed previously posted matches while preserving alerts for postings after the last completed scan.
- New company boards silently record their current postings on the first successful fetch; subsequent postings can alert. Existing boards retain their behavior and aggregate feeds are unchanged.
- Keyword matching is whole-word, so "intern" no longer matches "International".
- `N/A`, `TBD`, `unknown`, and `none` seasons are treated as unknown (`keep_unknown_terms` decides).
- A single stale source no longer fails the run; only broad outages (more than 5 stale sources, or 10% of sources), stuck deliveries, or sync errors do.
- A source down 5h+ opens a `source-down` GitHub issue, closed on recovery or removal, and can dispatch `source-doctor.yml` to investigate when `SOURCE_DOCTOR_ENABLED` is set.
- Old Mission Capital moved to its Ashby board.
- New `exclude_keywords`: civil engineering, chemical, chemistry, structural, geotechnical, hvac, welding.

### Fixed
- Updated Browserbase and Sword Health to their verified Greenhouse boards.
- SMTP now verifies certificates.
- Untrusted feed fields are cleaned; Discord link text is escaped.
- Host checks use dot boundaries, and ATS URL parts are quoted.
- Pinger alerts send `allowed_mentions: { parse: [] }`.

### Security
- Open until the owner acts: S1 (secrets reachable from branch workflows), S2 (`notion_state.json` publishes a user's Discord ID, name, and application URLs), branch protection. Details: `sai_docs/archive/05-owner-checkout.md` on the [`sai-dev` branch](https://github.com/Internship-Watcher/internship-watcher/tree/sai-dev/sai_docs).
