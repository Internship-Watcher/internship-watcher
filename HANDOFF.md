# Handoff: Supabase pipeline and website

## PR #29 · INTRN release handoff · December 11, 2026

[Review the combined changes](https://github.com/Internship-Watcher/internship-watcher/pull/29) from `frontend-redesign` into `main`. This branch includes the website, board coverage and pipeline alert changes. Shared posting refresh requires migration `20261213000000_posting_snapshot.sql`. Merging and production deployment are separate steps.

### What changed

- The [website](site/README.md) has a responsive feed with local company icons, provider-aware login, a tracker that follows jobs across sources, and job details with pay and eligibility excerpts.
- For you ranks up to ten untracked roles using the signed-in user's preferences and saves. Latest stays chronological. No paid model runs during ranking or refresh.
- Filters update in place. The server shares public listings for 60 seconds and refreshes them in the background, with a five-minute maximum snapshot age. Account data stays request-specific. The first request in a new process can take longer.
- The index omits explicitly inactive Simplify and Vansh roles. Pay and sponsorship matches have partial coverage. A sponsorship mention can be a refusal. Saved applications remain intact.
- `ef71223f` retires stale direct boards for xAI, Cursor and Chroma and retains aggregate matching. `40501491` adds an earlier pipeline freshness warning to the [pinger](internship-pinger/README.md).

### Rollout and verification

1. Follow [site setup](site/README.md) for Node, Supabase and OAuth return URLs. Run `npm ci` from `site/`. Generate the posting and status files with `npm run index:postings`. These generated files and credentials stay out of Git.
2. For production follow [shared refresh setup](site/README.md#production-refresh-for-vercel-and-other-immutable-deployments): apply both migrations before merging (if the host deploys `main` automatically, the site must not go live without its tables), then merge to main, run Refresh website postings on main, run `npm run verify:postings` from `site/`, then set `POSTING_INDEX_SOURCE=supabase` and redeploy. The installed macOS LaunchAgent runs only on the development Mac. After 48 hours without a refresh, posting filters disappear and aggregate status files expire.
3. Run `npm test`, `npm run lint`, `npx tsc --noEmit` and `npm run build` in `site/`. With a production preview running, run `npm run test:feed` against it. Check Google sign-in from a filtered URL, a save and reload, and For you with a test account before a public rollout.
4. Review the next pipeline run after merge. The alert change takes effect when the Cloudflare Worker is deployed. Confirm the alert destination before deployment. No Worker deployment or production account writes were part of PR preparation.

The preview status, Discord pilot and release priorities are in `avy_docs/next-steps.md` on the [`avy-dev` branch](https://github.com/Internship-Watcher/internship-watcher/tree/avy-dev/avy_docs).

## Historical pipeline notes

The pipeline notes below are from 2026-11-29. The original design is `avy_docs/dbplan.md` on the [`avy-dev` branch](https://github.com/Internship-Watcher/internship-watcher/tree/avy-dev/avy_docs).

## Where things stand

- **`main` is live.** PR #18 (Supabase pipeline and website) and PR #19 (Sai's coverage, filtering and Workday laptop work) are both merged. The `sai` branch is kept, as Sai asked; don't delete it.
- **`pipeline.yml`** runs on schedule and succeeds. The `*/10` cron is best effort, and GitHub has been spacing runs about 7 hours apart (see step 1 below).
- The first run after #19 found 1,312 matching postings, 614 of them new. That's backlog from the wider filters, now shown on the site as first seen 2026-11-29. Nobody is alerted, because the pipeline has no alerts yet.
- **Supabase project `internship-watcher`:** ref `mkphndqkihjanumsyrli`, URL https://mkphndqkihjanumsyrli.supabase.co, free plan, us-east-1.
  - As of the December 13 preflight, `feed_jobs` was readable but the public API did not report the two new tables. Confirm `20261213000000_posting_snapshot.sql` and `20261213000100_recommendation_dismissals.sql` in the target project before enabling the features.
- **`workday_laptop` role:** it exists, but its password isn't set yet. Until Sai sets it and the laptop writes its first row, the pipeline skips Workday ("laptop results stale"). Sai was emailed the steps on 2026-11-29.
- **GitHub `production` environment secret:** `DATABASE_URL` (session pooler, host `aws-1-us-east-1.pooler.supabase.com`). The password is also in Pane as `internship-watcher/DB_PASSWORD`.
- **The Discord bot** runs from the public legacy repo `avyukthNarra/internship-watcher-discord`, on the old code, so it does not get #19's changes. `watch.yml` is disabled in this repo.

## Waiting on Sai

1. Set the `workday_laptop` password: `alter role workday_laptop password '...'` in the Supabase SQL editor. If Sai has no project access, Avy sets it and sends it privately.
2. Save `WORKDAY_DATABASE_URL` on the laptop, run `workday_fetch.py --db` once, and enable the scheduled task.
3. Confirm the next `pipeline.yml` run shows the Workday boards as OK instead of SKIPPED.

## Next steps (in order)

1. **Reliable schedule.** Point the Cloudflare pinger at `pipeline.yml` in this repo, or add a second trigger, so runs happen about every 10 minutes instead of whenever GitHub gets to them.
2. **Turn on sign-in in Supabase** (Authentication → Sign In / Providers):
   - **Discord:** discord.com/developers → app → OAuth2. Add the redirect `https://mkphndqkihjanumsyrli.supabase.co/auth/v1/callback`, then paste the client ID and secret into Supabase.
   - **Google:** Google Cloud Console → Credentials → OAuth client (Web), with the same redirect URL.
   - Turn on **Allow manual linking**.
   - Under URL Configuration, set the Site URL and add the redirects `http://localhost:3000/**` and `https://<vercel-domain>/**`.
3. **Deploy the website on Vercel.** Root Directory `site`, Next.js, Node 22.
   - Env vars: `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`, listed in `site/.env.example`.
   - Add the Vercel domain to the Supabase redirect URLs.
4. **Smoke-test signed in:**
   - sign in with Discord, which should fill `profiles.discord_user_id`;
   - save a job, then Mark applied, and check that `applied_at` and the follow-up date fill in;
   - edit the top list, then reset it;
   - export the tracker as CSV.
5. **Per-user alerts:** match new jobs against each user's preferences and top list, add rows to `notifications`, and send Discord DMs or email. DMs only reach users who share a server with the bot.
6. **Discord 📌 pins and `#applied` links → `user_jobs`**, matched on `profiles.discord_user_id`.

## Known issues from the PR #19 review (parked)

1. **Site duplicates and closed jobs: fixed by PR #24** (`public.feed_jobs`). What's left from it:
   - vanshb03 `go.vansh.nyc` shortlinks don't share an identity with the board URL, so those duplicates remain (needs a fingerprint fallback).
   - `user_jobs` still points at the row a user saved. Once a board copy appears, the feed card shows the board row's id, so a job saved from the Simplify copy looks unsaved and can be saved twice. Fix before sign-in goes live.
   - `first_seen` is the earliest sighting from any source, so a job a feed listed more than 45 days ago stays outside the default window even when a board picks it up today.
   - With a source filter (Simplify, Jobright), postings that also exist on a direct board don't match, because the row shown is the board's.
2. **Truncated Workday boards close live jobs.** The laptop's page cap (200 jobs on NVIDIA, Marvell, RTX, ASML and others) isn't reported in `workday_results`, so `close_missing_jobs` closes jobs that were just past the cap, and `feed_jobs` then hides them, including their open Simplify copy. 38 of 862 Workday rows were closed on 2026-11-30.
   - Fix: the laptop adds `truncated` per board (schema change in `workday_results.validate_results` and `workday_fetch`, deployed laptop first), and `pipeline.py` leaves truncated boards out of `board_sources_ok`. The same applies to direct GitHub Workday scans, where `SOURCE_HEALTH[url]["truncated"]` is already set but ignored.
3. **A silent laptop outage.** If the laptop stops writing, every Workday board is `skipped` forever: no `failing_since`, no source-down issue, exit code 0.
   - Fix: record `fetched_at` age in the health document, and warn or fail once it's older than about 24 hours.
4. **Aggregate jobs never close.** `close_missing_jobs` only closes jobs from direct boards, so postings from SimplifyJobs, vanshb03 and Jobright stay open until something else closes them.
5. **Quiet reseeding only exists in `watcher.main`.** When filters widen, the pipeline inserts the backlog as new rows. That's harmless now, but it matters once per-user alerts exist: seed by `date_posted` before alerting, or alerts will flood.
6. **Top routing.** A company marked `"top": false` that also matches `simplify.company_keywords` (Rockwell Automation, Sierra Nevada, Motorola Solutions) still routes to the top webhook and stays in `default_top_companies`.
7. **Smaller items:**
   - `public.top_jobs` is still executable by everyone; harmless, since it runs with the caller's permissions.
   - `laptop/README.md` opens with the older git-results-repo setup; the Supabase path is described in `sai_docs/09-workday-laptop.md` on the [`sai-dev` branch](https://github.com/Internship-Watcher/internship-watcher/tree/sai-dev/sai_docs) (Sai's working docs, not on main).
   - `workday_fetch.py --db` errors are logged with full tracebacks to `laptop/workday.log`.

## Housekeeping

- **Pinger (Cloudflare Worker `internship-pinger`).** It still triggers the disabled `watch.yml`, which causes hourly ⚠️ alerts.
  - Set `REPO` = `avyukthNarra/internship-watcher-discord`, or repoint it at `pipeline.yml` (next step 1).
  - Scope `GH_PAT` to the right repo, Actions only, with an expiry.
- **Rotate the database password.** It appeared in a Claude session's output on 2026-11-25. Reset it in Supabase, then update GitHub `production` → `DATABASE_URL` and the Pane secret.
- **Rotate the Notion token.** The legacy bot has no `NOTION_TOKEN`, so Notion, pins and applied tracking are off there until one is added.
- **Remove the old deploy key** "internship-watcher bot (watch.yml)" from `internship-watcher-state`, and remove this repo's unused Discord and Notion secrets.
- **Delete the stale branch** `dependabot/pip/requests-2.34.2`. Keep `sai`.

## Useful commands

```sh
scripts/db_test.sh                       # local Postgres: schema + RLS tests + DB tests
python -m unittest discover -s tests -v  # full suite (DB tests need TEST_DATABASE_URL)
DATABASE_URL=... python pipeline.py      # one pipeline run against Supabase
```
