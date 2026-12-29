# Internship Watcher website

Next.js App Router website for the Internship Watcher, using Supabase Auth and Postgres. Node.js 22 is the supported runtime. The app uses the schema in the repository's ordered Supabase migrations; the existing initialization migration is unchanged.

## Local development

1. Install Node.js 22 and npm.
2. Copy `.env.example` to `.env.local` and set the Supabase project URL and anon key.
3. In Supabase Auth, enable Discord and Google providers and configure their provider credentials.
4. Apply the repository migrations in order, including `supabase/migrations/20261126000200_feed_fn.sql`, which adds the paginated top-company feed RPC.
5. Install dependencies and run the dev server:

   ```sh
   npm install
   npm run dev
   ```

   Open [http://localhost:3000](http://localhost:3000).

The app only uses Supabase's public project URL and publishable key. Row-level security enforces account access. These values are safe to ship to a browser; do not put a service role key in this project or in any `NEXT_PUBLIC_` variable.

## Environment variables

| Variable | Description |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Public Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public Supabase publishable key (`sb_publishable_…`) |

The example file contains the real public project URL and publishable key. Keep `.env.local` local; it is ignored by git.

## Supabase Auth redirects

In **Supabase Dashboard → Authentication → URL Configuration**, set the Site URL to your local URL while developing (`http://localhost:3000`) or your production Vercel domain after deployment. Add these Redirect URLs so OAuth callback query strings are accepted:

- `http://localhost:3000/**`
- `http://127.0.0.1:3000/**` if you preview using the numeric loopback address
- `https://<vercel-domain>/**`
- Your custom domain, if configured: `https://<custom-domain>/**`

For Discord and Google, set each provider's OAuth callback/redirect URI to the Supabase callback URL shown in that provider's Supabase configuration panel. In Supabase Auth provider settings, enable **Allow manual linking** so an existing signed-in account can connect Discord from Settings.

### Troubleshooting sign-in

The login page checks the public Supabase Auth settings on each request. A disabled Google or Discord provider returns HTTP 400 before the browser reaches the provider. Enable the provider in Supabase Authentication and reload the login page.

For Google, create a Web application client in Google Auth Platform. Use the Supabase callback above as the authorized redirect URI. Save the client ID and secret in the Google provider settings in Supabase. Keep the secret out of the frontend. Start and finish sign-in on the same local hostname so the browser can access the verification cookie.

## Vercel deployment

Import the GitHub repository into Vercel and configure:

- **Root Directory:** `site`
- **Framework Preset:** Next.js
- **Node.js Version:** 22.x
- **Install Command:** `npm install` (or leave the default)
- **Build Command:** `npm run build`
- **Output Directory:** leave blank/default for Next.js

Set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in Vercel Project Settings → Environment Variables for Preview and Production (and Development if using Vercel CLI). Add the production Vercel callback URL to Supabase Auth Redirect URLs, then redeploy after changing environment values.

## Website CI

`.github/workflows/website.yml` runs for pull requests and site/workflow pushes with dummy public configuration, no production secrets. Reproduce from `site/` with Node 22.18+ and `npm ci`, `npm test`, `npm run lint`, `npx tsc --noEmit`, `npm run build`.

## Scripts

- `npm run dev` — local development
- `npm run build` — production build
- `npm run start` — serve a production build
- `npm run lint` — ESLint

## Company icons

The feed, tracker and company settings use the same local icons. Match the employer name in `src/lib/company-domains.json` to a verified company domain. Avoid guessing from recruiting links because multiple employers use the same job boards. Unknown names and image errors fall back to initials.

From `site/`, run `node scripts/company-icons.mjs` to download missing PNGs from Google's favicon service. The script uses Sharp from the Next.js installation. Use `--refresh` to update existing assets. Inspect new icons for placeholders and contrast, then run `npm test` and include the PNGs in `public/companies/` with the mapping. No external icon requests are made by users' browsers.

## Role details

Click a role title to open its details, or use the adjacent arrow to open the original posting directly. Left and right arrow keys move between loaded roles. Escape closes the panel. Copy link copies the original posting URL.

For signed-in **For you** feedback, apply `supabase/migrations/20261213000100_recommendation_dismissals.sql` before rollout. Without the table the control stays hidden. **Not interested** excludes the canonical job identity for this account only. Undo restores eligibility for the most recent dismissal while the feed remains open. Latest and tracker history are unchanged.

The feed loads descriptions only when requested. The server checks the role against `feed_jobs`, then requests a public Greenhouse, Lever or Ashby board using its source ID or a recognized board link. Ashby returns the board as a whole. SmartRecruiters uses the individual posting API. For Jobright, the server reads public JSON-LD only when the page ID, feed ID and structured posting identifier agree. Jobright and SmartRecruiters are detail-only: opening one may show pay, but does not add it to the scheduled pay or sponsorship index. Only the selected job's text is returned to the browser. Unsupported sources and removed descriptions fall back to the posting link. First seen records when the pipeline discovered the role.

The details panel highlights pay, work authorization and education using sentence patterns. It includes structured compensation from supported boards when available. Selecting an excerpt jumps to the matching text. A missing match says nothing about eligibility or pay. After opening a role, its feed row can show one short pay statement or “Pay details” for longer or multiple statements. This preview lasts only while the row stays mounted.

## Pay and sponsorship filters

From `site/`, run `npm run index:postings` with Node 22.18+ and the usual public Supabase variables. The command reads the last 45 days of feed IDs and URLs, groups supported links by board and checks each board once with four workers. The generated `.posting-index.json` contains matching IDs, short pay previews and sponsorship flags. It is ignored by Git. No database writes or service key are needed.

In file mode (default), refresh daily on the same filesystem as the Next.js server. For an immutable deployment, use the shared snapshot below. For a local Mac, use the optional daily scheduler below. A failed scan with no descriptions or over 25% board failures leaves the previous file intact. After 48 hours or without a file the new controls disappear. Existing filtered links offer to remove those filters.

The pay filter requires a recognized monetary amount. Sponsorship mentions include refusals. The narrower option looks for explicit welcoming language and excludes common restrictions. These are text matches with partial coverage. Check the original posting before relying on any match.

The same command refreshes Simplify and Vansh status files. To refresh just those two sources without scanning employer boards, run `npm run index:postings -- --status-only`. Only an explicit inactive flag on an exact, source-specific listing ID hides a role. Active duplicates win. Missing IDs, age limits and a listing leaving a rolling feed do not establish closure. Failed sources keep their previous file until its 48-hour expiry. This affects website feed results, counts and digests only. No database records or application history are deleted. Explicit sponsorship offers from active aggregate listings are labeled separately from employer text matches.

### Production refresh for Vercel and other immutable deployments

From `site/`, `npm run verify:postings` reports `firstExpiry` (UTC) for the earliest of the three sources. Exit code 2 means the data is still usable but has at most 12 hours left; code 1 means verification failed. This check does not schedule a refresh or write to production.

1. Apply `supabase/migrations/20261213000000_posting_snapshot.sql` after the existing migrations, before enabling the refresh. The only new table holds one public snapshot. Anonymous and authenticated users can read it but cannot publish. No tracker data is included.
2. Confirm the public configuration in `site/.env.example` points to the same project as the existing GitHub `production` environment's `DATABASE_URL`. After merge, run **Actions → Refresh website postings → Run workflow** on `main`. The Node scan has no database credentials; only `publish_postings.py` receives the secret. Never put it in the site environment. The workflow also requests runs at 03:23 and 15:23 UTC, best effort, separate from discovery.
3. Wait for the final verification step. It reads the snapshot using only public site credentials and compares all three components against this run. A readback failure does **not** undo a successful database write. From `site/`, `npm run verify:postings` checks the target configured in `.env.local` for readable, fresh board and aggregate data without requiring local files. If it fails, confirm the project, migration, grants and publication time before switching sources. Set server variable `POSTING_INDEX_SOURCE=supabase` on the site host and redeploy once. Verify `/?pay=1` and the coverage indicator. No daily build or laptop is needed. Remove the variable and redeploy to return to local files. Without fresh local files, posting filters and aggregate closure flags will be unavailable; the main feed still works.

A failed scan or invalid/older publication leaves the last good snapshot intact. Check failed or missed runs before the 48-hour expiry; manually rerun on `main` after fixing a failure. Each server process shares reads for five minutes and retries failures after 30 seconds. Expiry still applies to cached evidence. Without usable data the normal feed stays available, but expired filters and inactive-ID suppression are unavailable. For local tests keep file mode, or use a disposable Postgres database for publisher tests; never run the test suite against production.

### Daily refresh on macOS

In the permanent serving checkout, install dependencies, configure `site/.env.local` with the public Supabase settings and run these commands from `site/`.

- `npm run refresh:mac -- install` installs the signed-in user's LaunchAgent. Run again after changing Node paths.
- `npm run refresh:mac -- status` shows the last exit code and log path.
- `npm run refresh:due` checks freshness immediately.
- `npm run refresh:mac -- remove` unloads and removes this checkout's agent. Do this before moving the checkout.

The agent runs at login and at minute 17 each hour, including a catch-up after sleep. It skips network access while all three files are younger than 24 hours. It refreshes just the two status feeds when only those files need attention. Failed runs retry at the next check using the existing file timestamps. Jobs are local to this Mac and require a logged-in user. The agent uses the Node executable and checkout path captured at install time, reads the environment file at runtime and writes output to `~/Library/Logs/local.intrn.refresh-postings.log`. The log stays after removal.

### Feed responsiveness

The first request in each server process loads up to 45 days of public `feed_jobs` and the default companies with the anonymous Supabase client. The process reuses this snapshot for 60 seconds. After that, the next request triggers a background refresh. A snapshot older than five minutes requires a successful reload. Concurrent loads share one request sequence. Serverless instances maintain their own copies, so allow for a slower cold start and monitor database egress.

The first render and `GET /api/feed` use the same filters and ordering. The browser updates the selected control immediately, cancels outdated requests, and commits the newest response and URL together. Load more sends the role IDs already visible and switches to a fixed-size cursor once 10,000 roles have loaded. Personal companies, tracking, preferences and the resulting pages are request-specific. Keep the endpoint private and uncached.

Run `npm run test:feed` from `site/` with a running production preview at `http://127.0.0.1:3000` and Chrome installed. Set `FEED_ORIGIN` for a different preview or `CHROME_PATH` for a different Chromium executable. The test uses an isolated browser. Time the initial load separately from repeat clicks.

### Status and owner analytics rollout

- Deploy the pinger with the status endpoint first. Check `GET /status.json` returns 200 and a current `last_check_at` with nonempty `components`. Set `STATUS_JSON_URL` server-side if the default hostname differs. Visible tabs request an update every minute; snapshots may be cached for 60 seconds.
- On a disposable local Postgres database use `bash scripts/db_test.sh` from the repository root. Apply the reviewed analytics migration before enabling collection, then have a database administrator add verified account UUIDs to `public.site_owners`. Verify a non-owner cannot read `/analytics` and an owner can. If the original migration has already run, use a new forward migration for these changes instead of replaying it.
- Leave `ANALYTICS_SALT` and `SUPABASE_SERVICE_ROLE_KEY` unset to disable the collector locally. Set both only in the intended server environment. Use a random salt and a server-only Supabase service-role JWT for the same project. This key is privileged: never use a `NEXT_PUBLIC_` prefix, expose it in browser code or commit it. Restrict direct RPC writes even when the beacon is disabled. Check for sanitized write warnings and verify a known visit in the dashboard; HTTP 204 alone is not proof of storage.
- Daily visitor hashes are estimates, not unique people across days. Sessions reset after 30 minutes of inactivity or at midnight UTC. Open feed jobs use the deduplicated 45-day window; discovery volume counts raw source records.
