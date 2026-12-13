# INTRN frontend handoff

## Commit convention

Include an entry in the same commit as each change, including documentation and fixes. Use the exact commit subject as the heading. Record the problem, the implementation and important paths, checks run with results, and any rollout steps, risks or unfinished work. Write “not run” for skipped checks. Keep generated data, credentials and private user details out of this file.

Find the hash with `git log --oneline -- docs/frontend-handoff.md`. A commit cannot contain its own final hash. The nine earlier commits are indexed by hash below so their history stays intact.

## feat(site): refine acronym search and surface snapshot expiry

`feed-selection.ts` now matches known abbreviations at word boundaries. FeedBrowser explains aliases with a query-only clear action. `verify:postings` reports the earliest source expiry and returns 2 in the last 12 hours; this is an on-demand check, not a scheduler. No migration needed. 104 site tests, lint, TypeScript, production build, Chrome navigation and phone-width filter preservation passed. 11 Worker tests passed; 196 Python tests ran with 15 database skips. Real OAuth and deployment not run.

## fix(site): restore dismissal clicks and verify production snapshot readback

The full-row title intercepted dismissal clicks. `recommendations.css` elevates the button and `check-feed.mjs` exercises real clicks with mocked account requests on mobile and desktop. Preferences no longer prefetches an authenticated route. `postings.yml` now checks that the anonymous API returns exactly the published files; `npm run verify:postings` independently checks freshness. Database CI covers dismissal isolation, undo and account deletion; `scripts/db_test.sh` runs the full suite.

Passed: all 196 Python tests on disposable PostgreSQL with RLS checks, 11 Worker tests, 97 website tests, lint, TypeScript, production build, Chrome navigation and simulated feedback. A simulated public endpoint accepted matching data and rejected an older snapshot. Production readback returned PGRST205 before migration. Production migration, live OAuth, publication and deployment not run. See the [release handoff](../HANDOFF.md).

## feat(site): verify website PRs and publish shared posting snapshots

The website lacked CI and production indexes depended on local files. `.github/workflows/website.yml` checks the site without credentials. `postings.yml` refreshes public inputs separately on main; `publish_postings.py` replaces a single Supabase snapshot only after all sources succeed. `site/src/lib/posting-index.ts` keeps local mode by default. See the [production runbook](../site/README.md#production-refresh-for-vercel-and-other-immutable-deployments) for migration, initial manual run, verification and `POSTING_INDEX_SOURCE=supabase`.

Passed locally: clean install with placeholder public settings, 83 website tests, lint, TypeScript, production build, 11 Worker tests, 196 Python tests and RLS checks on disposable PostgreSQL. Actual GitHub workflows, production migration, deployment and signed-in browser checks not run.

## fix(tracker): filter and export across pages and reject stale edits

The table previously filtered, sorted and exported only loaded applications. `site/src/lib/tracker.ts` now applies status and stable ordering before paging and guards tracker edits by `updated_at`. `tracker-csv.ts` reads every matching page and rejects inconsistent totals or duplicate IDs. No migration.

Passed: 76 website tests including mocked requests for 250 roles, lint, TypeScript, production build, 11 Worker tests and 179 Python tests (14 skipped). Signed-in browser checks not run: sort by company, export a status with over 100 matches and attempt conflicting edits in two tabs using a test account.

## chore: combine release fixes and document PR #29

The [release handoff](../HANDOFF.md) covers the full branch, including the original redesign (`cc26b2f5`) and its feed test (`8273c02b`). Integrated the standalone board coverage (`ef71223f`) and pipeline alert (`40501491`) fixes. Updated `tests/test_feed_db.py` to find the active public snapshot loader after the feed refactor. The integration test still exercises the real relation as the anonymous database role.

At PR preparation, 193 Python tests passed with temporary PostgreSQL and the row-level security checks, along with 11 pinger tests, 66 site tests, lint and TypeScript. The production build passed on retry after a Google font loader error. The Chrome check passed against the local preview. Verify deployment settings separately. No CI outcome is assumed.

## perf(feed): reuse public listings and update filters without page navigation

Degree switches sometimes stalled after a successful page response, and each filter repeated database scans. `site/src/lib/public-feed.ts` caches only anonymous public jobs and default companies for 60 seconds per process. `feed-selection.ts` derives matches, counts and digest together. Latest and For you keep account data request-specific. `feed-browser.tsx` updates controls immediately, aborts superseded requests and synchronizes history with results from `/api/feed`. The first server render and subsequent requests share the same selection code.

Verified 66 unit tests, lint, TypeScript and production build. Seven local route comparisons matched the previous counts and first five roles. In one warm, signed-out Chrome run, degree changes took 66–101 ms, pay changes 67–82 ms and history 30–34 ms. Verified rapid degree plus pay selection, mobile width and 100 unique rows after Load more. Run `npm run test:feed` from `site/` with a running preview. The [site README](../site/README.md#feed-responsiveness) describes the test and refresh policy. Cold loads and authenticated reads can take longer. No production deployment or real-account writes were performed.

## feat(feed): add a personalized For you shortlist

Added `/?view=for-you`, the Latest switch, ranked rows and reasons, and a Settings switch for the existing company restriction. The server component `site/src/components/feed/for-you.tsx` uses the [ranking policy](recommendations.md) and account-scoped reader from `ec6d423d`. Explicit filters stay in the URL. Suggestions reuse the existing role dialog and tracker controls. No migration or extra service needed.

All 54 tests, lint, TypeScript and the production build passed. Tested mobile and desktop, the signed-out return path, ten ranked results, keyboard navigation and saving a role with a synthetic account on an isolated local server. Reloading omitted the saved identity. A separate read used public listings with fictional preferences. Real authenticated Supabase writes were not tested. Full candidate reads remain the largest latency cost.

## feat(recommendations): rank untracked roles against private preferences

Added the user-scoped profile reader and pure ranking logic in `site/src/lib/recommendation-profile.ts` and `recommendations.ts`. Read preferences and stable pages of tracker identities and saved categories. Exclude all tracked identities. Require positive evidence, rank before selecting ten roles and return at most two reasons. Unknown dates cannot earn points. No API key, schema change or private notes required.

The 17 targeted profile and ranking tests pass, including account isolation, source duplicates, term restrictions, empty preferences and older matches. The engine is separate from its feed integration. The public candidate query and browser behavior are covered by the next entry.

## docs: record frontend handoffs and plan recommendations

Added this history and linked it from [HANDOFF.md](../HANDOFF.md). The [recommendations plan](recommendations.md) separates proposed behavior from shipped functionality. Checked the nine subjects against local Git history, verified relative links and ran `git diff --cached --check`. No runtime code changed. App tests were not run for this documentation change.

## Earlier work on frontend-redesign

These are retrospective entries. The checks below are repeatable verification steps, not a claim that each historical commit ran the current suite. See [site setup](../site/README.md) for environment and refresh commands.

| Commit | What changed and how | How to verify and what to watch |
| --- | --- | --- |
| `7a666951` | Daily local refresh. The macOS LaunchAgent runs `site/scripts/refresh-due.mjs` at login and hourly. File timestamps select a full scan, a status refresh or a skip. | In `site/` run `npm run refresh:mac -- status`. The installed agent needs a logged-in user and the original checkout. It does not refresh a remote deployment. |
| `80a66130` | Removed explicitly inactive Simplify and Vansh roles from feed pages, counts and digests. `listing-status.ts` checks source-specific IDs and gives an active duplicate precedence. | Run `npm run index:postings -- --status-only` and compare degree counts. Saved applications remain in the tracker. Status files expire after 48 hours. |
| `d7747090` | Added indexed pay and sponsorship filters. `site/scripts/index-postings.mjs` groups public board requests. `feed.ts` intersects matches with the existing filters before pagination. | Test `/?pay=1&sponsor=welcome` and Load more. Coverage is partial. A sponsorship mention can be a refusal. |
| `f370c632` | Added pay, authorization and education excerpts. `role-highlights.ts` retains text offsets and `posting-highlights.tsx` uses them for navigation. | Open a supported role, jump to an excerpt and return using the keyboard. Missing evidence leaves eligibility unknown. |
| `aa08c213` | Added the role dialog in `job-details.tsx` with previous and next navigation and shared tracker actions. | Navigate with arrows and Escape on a loaded list. Verify saving in the panel updates its feed row. |
| `5e678156` | Added on-demand text in `site/src/app/api/job-description/route.ts`. The route looks up a public feed role before fetching from a recognized board. | Test Greenhouse, Ashby and Lever links plus an unsupported posting. The original link must remain available. |
| `38585b59` | Preserved tracker state across changes of job source. `feed-tracking.ts` resolves applications by shared identity and writes target the tracked job. | Check a saved role after its source changes. Test conflicting edits in two tabs. |
| `00ef1229` | Updated login and the auth callback to reflect provider availability and preserve the originating host and return path. | Sign in from a filtered feed and confirm the callback returns there. Provider credentials and redirects still depend on Supabase settings. |
| `16664876` | Redesigned the app shell and feed, introduced local company icons and cursor pagination. See the [design notes](frontend-redesign.md). | Check mobile and desktop, a missing icon and consecutive pages with tied timestamps. |
