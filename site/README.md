# Website

The Internship Watcher website: a Next.js app that shows the jobs the pipeline saves in Supabase. People sign in with Discord or Google to track applications.

**Contents:** [Run it locally](#run-it-locally) · [Environment variables](#environment-variables) · [Sign-in](#sign-in) · [Hosting on Vercel](#hosting-on-vercel) · [Checks](#checks) · [How the feed loads](#how-the-feed-loads) · [Feed filters and Your companies](#feed-filters-and-your-companies) · [Tracker](#tracker) · [Alerts](#alerts) · [Role details](#role-details) · [Pay and sponsorship filters](#pay-and-sponsorship-filters) · [Public pages](#public-pages) · [Company icons](#company-icons)

## Run it locally

1. Install Node.js 22.18 or newer (22.x).
2. Copy `.env.example` to `.env.local`. It already has the real public project URL and key, so your local site shows live jobs. Accounts and tracker changes are live too.
3. Install and start:

   ```sh
   npm install
   npm run dev
   ```

   Open [http://localhost:3000](http://localhost:3000).

To use your own Supabase project instead, apply every migration in `supabase/migrations/` in order and set up [sign-in](#sign-in).

## Environment variables

| Variable | Needed | What it is |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Public project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | Public key (`sb_publishable_…`) |
| `POSTING_INDEX_SOURCE` | On a host | Set to `supabase` to read [pay and sponsorship data](#pay-and-sponsorship-filters) from the database instead of local files |
| `SUPABASE_SERVICE_ROLE_KEY` | For deleting accounts | **Private** Supabase key with full access |
| `NEXT_PUBLIC_SITE_URL` | No | The site's public address, used in link previews. Without it, Vercel's production address is used, then `localhost` |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | For phone alerts | Public Web Push key, the same as the sender's `VAPID_PUBLIC_KEY` |
| `DISCORD_APP_PUBLIC_KEY` | For Discord alerts | The Discord app's public key, used to check button clicks |

The two `NEXT_PUBLIC_SUPABASE_` values are safe in a browser, because database rules control what each account can reach. `SUPABASE_SERVICE_ROLE_KEY` is not. Set it only on the server, never with a `NEXT_PUBLIC_` prefix, and never commit it. Git ignores `.env.local`.

## Sign-in

In **Supabase Dashboard → Authentication → URL Configuration**, set the Site URL to your local URL while developing (`http://localhost:3000`) or your production Vercel domain after deployment. Add these Redirect URLs so OAuth callback query strings are accepted:

- `http://localhost:3000/**`
- `http://127.0.0.1:3000/**` if you preview using the numeric loopback address
- `https://<vercel-domain>/**`
- Your custom domain, if configured: `https://<custom-domain>/**`

For Discord and Google, set each provider's OAuth callback/redirect URI to the Supabase callback URL shown in that provider's Supabase configuration panel. In Supabase Auth provider settings, enable **Allow manual linking** so an existing signed-in account can connect Discord from Settings.

Feed pages and searches share one verified account lookup per request. A signed-out feed visit or watch check makes no session lookup. The server uses Supabase Auth to verify the session. Middleware refreshes an expired one before a page renders, because pages cannot save the new cookies. Session refresh and page verification each have a five-second time limit. If Supabase times out or can’t be reached, the cookies are kept and the page offers a retry. Account deletion still uses `getUser()` for its authorization check.

Signing out ends the session in this browser and returns to the feed. Tracker and Settings clear the previous account’s content when the browser session changes, including changes made in another tab. Cancelled or failed Discord linking returns to Settings with a message beside Discord.

### If sign-in fails

The login page checks the public Supabase Auth settings on each request. A disabled Google or Discord provider returns HTTP 400 before the browser reaches the provider. Enable the provider in Supabase Authentication and reload the login page.

For Google, create a Web application client in Google Auth Platform. Use the Supabase callback above as the authorized redirect URI. Save the client ID and secret in the Google provider settings in Supabase. Keep the secret out of the frontend. Start and finish sign-in on the same local hostname so the browser can access the verification cookie.

## Hosting on Vercel

Vercel hosts the site and deploys it when `main` changes. These are its settings.

Import the GitHub repository into Vercel and configure:

- **Root Directory:** `site`
- **Framework Preset:** Next.js
- **Node.js Version:** 22.x
- **Install Command:** `npm install` (or leave the default)
- **Build Command:** `npm run build`
- **Output Directory:** leave blank/default for Next.js

Set the [environment variables](#environment-variables) in Vercel Project Settings → Environment Variables, for **Production only**. Keep previews off (Settings → Build and Deployment → Ignored Build Step → only build production), because they would use the live database. Add the production Vercel callback URL to Supabase Auth Redirect URLs, then redeploy after changing environment values.

## Checks

Run these from `site/`:

```sh
npm ci
npm test
npm run lint
npx tsc --noEmit
npm run build
```

GitHub runs the same checks on pull requests (`.github/workflows/website.yml`), with placeholder settings and no secrets.

`npm run test:feed` tests the feed in a real browser. It needs Chrome and a running production build (`npm run build`, then `npm run start`) at `http://127.0.0.1:3000`. Set `FEED_ORIGIN` for another address or `CHROME_PATH` for another browser.

### Free-plan load check

Build with fixture settings, then run the estimate from `site/`.

```sh
NEXT_PUBLIC_SUPABASE_URL=https://load-check.invalid NEXT_PUBLIC_SUPABASE_ANON_KEY=fixture POSTING_INDEX_SOURCE=supabase npm run build
node scripts/load-check.mjs --people 100
```

The script runs the production request handler in memory with 22,750 synthetic jobs, one in eight of them new grad, and fixture Auth and database responses. It measures CPU and gzip bytes for HTML, search, and watched searches with and without new jobs. The monthly estimate uses 10 page views, three extra searches, and eight watched hours per person per day, and triples local CPU. It counts a full watch check at every polling interval by default. Use `--changes-per-day 48` to model one publication every 10 minutes. `--cold-starts`, `--start-units`, `--check-units`, `--deployments`, `--icon-revisions`, `--refreshes`, and `--public-mb` let you vary the hosting assumptions. `--dir <site-directory> --before` measures a build from before watched searches could skip an unchanged version.

The default estimate allows 1,000 first-page-equivalent cold starts per month. This is a planning assumption: Vercel doesn't say how long an idle server stays up on the free plan. Each start is charged 25 Data Cache read units of 8 KB, and each five-minute check 8. The shared Supabase payload budget is estimated separately at 436 MB per month. It includes 30 daily feed checkpoints, 60 posting snapshots, 4,300 warm deltas, 2,500 distinct cold catch-ups, and 17,280 metadata reads. The model adds the measured private response bytes and prints the cold-start headroom at the measured request costs.

## How the feed loads

Vercel's Data Cache shares a compressed daily checkpoint of jobs seen in the last 45 days and the default companies. On the live site, a starting server downloads that checkpoint from the CDN through `/api/feed/checkpoint/<day>`, because the free plan limits Data Cache reads by size. It reads the Data Cache directly if that fails, and always does on previews. This needs Vercel's system environment variables, which are on by default. Don't set `maxDuration`, `runtime` or `preferredRegion` on a page or route: Vercel would give it a separate server with its own copy of the jobs. Servers keep the merged copy in memory, check the publication version every five minutes and read only the changes they missed. Personal results are calculated per request.

The feed keeps its last good copy if a refresh fails or would empty it. Failed refreshes cool down for 10 seconds. "Updated" shows when the database last built the published feed.

An open page doesn't add new roles by itself. A note beside **Watch search** tells people to refresh. When someone comes back to a page that is at least ten minutes old, it makes one `/api/feed/watch` request and offers a button if new roles match its filters. It checks at most once every ten minutes, never while nobody returns to it, and never in For you. A watched search shows its own banner instead.

A watched search checks every eight minutes while visible and every nine minutes while hidden. Returning to the tab checks immediately. Each check is one request to `/api/feed/watch` with the last feed and posting version the tab saw. The server answers 204 without searching while that version is still current. The browser leaves the version out, so the search always runs, when it has more matches to read, when a posting's pay or sponsorship data expires, or after **Your companies** changes in this browser. A running tab normally alerts within 15 minutes of publication. The browser can pause background tabs, and closing the tab stops checks.
A server starting after midnight UTC can recover from yesterday's shared checkpoint during an outage.

The database snapshot keeps the other source's posting when it and a Jobright listing uniquely match each other. The match uses the same title words (ignoring intern and internship variants), equivalent company names, a shared city, and compatible seasons. It recognizes select longer company names and common standalone cities. Ambiguous listings stay separate. A matched company board's closure wins. If a matched aggregate listing closes and Jobright still lists the job, the feed can show the Jobright link. Either copy keeps its saved or hidden history in the merged opening.

Before migration `20270101000300_feed_changes.sql` is applied, the site uses an hourly full reload. Apply that migration and `20270101000400_posting_signals.sql` between pipeline runs, then deploy with `POSTING_INDEX_SOURCE=supabase` to enable the public version check.

The first page and `GET /api/feed` use the same filters and order. Changing a filter cancels the older request. **Load more** sends the IDs already on screen, and switches to a fixed-size cursor after 10,000 roles.

## Feed filters and Your companies

- **Tabs:** **Undergrad** shows internships. Titles only for graduate students (Master's, PhD, “Graduate”) are left out of the site and alerts, and BS/MS titles stay (`graduateOnly` in `src/lib/classify.ts`). **New grad** shows full-time new grad listings, newest roles first in Latest. It says “Coming soon” until the public feed has a new grad listing. The site reads `kind` from the feed and treats missing or unrecognized values as internships.
- **Location:** a state's name and abbreviation find the same roles, here and in Settings (`src/lib/places.ts`). "CA" also finds Canada. A city with a state must have the two side by side in the listing.
- **Term:** picking one keeps roles that list no term unless **Include roles with no listed term** is off. In internship tabs, a season typed in the search box must match exactly. New grad ignores seasons in searches, links and For you preferences.
- **Posted:** when we first found the role, not the employer's date.
- **Your companies:** starts empty and holds only what the person adds or stars. Signed-out visitors see the pipeline's default top companies instead. **For you** covers every company until the person limits it to theirs in Settings. Each tab counts and groups openings within its job kind, including company totals, the digest and watched searches.

## Tracker

The tracker opens sorted by last activity. Applied and follow-up dates can be changed or cleared, and **Remove** deletes a role with its notes and status history after asking. The feed's quick unsave never deletes notes.

Each account can hold up to 3,000 tracked jobs, 5 MB of notes and 5,000 **Not interested** roles. Past 10,000 status changes, the oldest are dropped. One request can change at most 10 tracked jobs or hidden roles. The database enforces this (`20270101001300_account_limits.sql`).

## Alerts

**Settings → Alerts** has three cards. Desktop is the existing **Watch search**. Discord and Phone are off until turned on, and say "Coming soon" while their key above is missing or migration `20270101000900_alerts.sql` isn't applied. Matching is shared with the sender in `src/lib/alert-match.ts`. Discord and Phone alerts cover internships only. Their daily estimate uses the last seven days of internships for the account shown in Settings. Desktop watches work in all job tabs. Turn off, Discord Stop, and Pause cancel any earlier Turn on still in progress.

- **Phone:** web push. `public/sw.js` only shows alerts and opens links on this site. Signing out removes that browser's subscription. Removing a phone in Settings only unsubscribes this browser when it still uses the address saved for the displayed account. `/phone-alerts` is the setup guide for iPhone and Android.
- **Discord buttons:** in the Discord Developer Portal, set **Interactions Endpoint URL** to `https://<site>/api/discord/interactions` after the site has `DISCORD_APP_PUBLIC_KEY` and `SUPABASE_SERVICE_ROLE_KEY`. Discord saves the URL only if the site answers its signed test.

## Role details

Clicking a role opens a panel; the arrow beside it opens the original posting. The left and right arrow keys move between loaded roles, Escape closes the panel, and **Copy link** copies the original link.

**Not interested** hides that job from **For you** for that account only. **Undo** brings back the last one while the feed stays open. Latest and the tracker don't change. **Settings → Hidden roles** lists these and can unhide them. Settings can also disconnect Discord (if Google can still sign you in) and delete the account; deleting needs `SUPABASE_SERVICE_ROLE_KEY` on the server.

Descriptions load only when someone opens a role. The server first checks that the role is in our feed, then reads it from:

- **Greenhouse, Lever and Ashby:** the public board, found by source ID or a recognized link.
- **Jobright:** the public page, only if the page, the feed and the posting all have the same ID.

SmartRecruiters, Oracle and other unsupported listings link directly to the original posting. The original link also stays available for postings that are gone. The browser only gets the text of the role that was opened.

The panel highlights pay, work authorization and education by matching sentences, and shows the board's own pay data when it has some. Clicking a highlight jumps to that text. **No match doesn't mean no pay or no restriction.** An opened role's row then shows a short pay note until it leaves the page. "First seen" is when our pipeline found the role.

## Pay and sponsorship filters

These filters use data collected ahead of time, because reading every posting live would be too slow. One command collects it:

```sh
npm run index:postings                   # everything
npm run index:postings -- --status-only  # only the SimplifyJobs and vanshb03 status files
```

It reads the ID and link of every job seen in the last 45 days, reads each linked Greenhouse, Lever and Ashby board once, and writes three files that Git ignores. Direct board IDs and supported board links qualify for the scan, including New grad board IDs. It needs only the public settings and never writes to the database.

**What the data means**

- The pay filter needs a wage or compensation amount. It ignores application fees.
- Sponsorship "mentioned" includes refusals. A refusal for interns or this role overrides a general welcome.
- Both are text matches and miss some jobs, so check the original posting.
- The status files hide a role only when its list marks that exact ID inactive, and an active copy wins. They change what the site shows, never the database or anyone's tracker.

**When it gets old:** each scan expires after **48 hours**. When no fresh posting data remains, the filters disappear and links that use them offer to remove them. A failed local scan keeps the previous files.

### On a hosted site

On Vercel the site checks one public version marker every five minutes. Servers share the compressed full snapshot and new-job signals, each cached by its own version. A failed read retries after 30 seconds and keeps the last usable data.

After saving new jobs, `pipeline.yml` checks up to 300 linked Greenhouse, Lever, and Ashby listings with up to four requests at a time and a 30-second scan budget. It groups jobs that share a board, and early results appear in filters and watched searches after the site's next cache check. The coverage note shows the counts from the last full scan. The incremental table holds up to 1,000 recent results.

- The optional scan runs only if the pipeline has time left. It can scan committed jobs even when the feed change log fails.
- The scan timestamps results when boards respond. It rejects invalid rows individually and logs how many eligible jobs went unchecked. The full scan picks those up and removes older incremental results for the jobs it checked.

- `.github/workflows/postings.yml` collects and publishes the full scan twice a day (03:23 and 15:23 UTC, best effort). The alert Worker also starts it every 12 hours. Keep the database secret in the workflows.
- Set `POSTING_INDEX_SOURCE=supabase` on the host and redeploy once. Then open `/?pay=1` and check that results and the coverage note appear.
- To refresh by hand, run **Actions → Refresh website postings → Run workflow** on `main`.

`npm run verify:postings` checks the shared copy and prints when the first part expires. Exit code 2 means less than 12 hours are left, and 1 means the check failed. The workflow runs it last; if only that step fails, the new data was still published.

### On a Mac

For a site served from this Mac, a small background job keeps the local files fresh. From `site/`, with `.env.local` in place:

- `npm run refresh:mac -- install` turns it on. Run it again if Node moves.
- `npm run refresh:mac -- status` shows the last result and the log path.
- `npm run refresh:due` checks right now.
- `npm run refresh:mac -- remove` turns it off. Do this before moving the folder.

It runs at login and at 17 minutes past each hour, only while you are signed in. It does nothing while all the files are under 24 hours old, and a failed refresh is tried again at the next check. The log is `~/Library/Logs/local.intrn.refresh-postings.log`.

## Public pages

`/terms`, `/privacy`, `/credits` and `/phone-alerts` work signed out and are linked from the footer. The sign-in page asks people to agree to the first two above its buttons. Keep the privacy page true to what the code stores. When you change the terms or privacy text, change its "Last updated" date, and show a notice on the site first if the change is important. `/credits` names the job lists and carries the license notices they require, so update it when a list is added or removed. The contact email and links are constants in `src/lib/contact.ts`: problems go to public GitHub issues, and a Discord feedback link appears once `DISCORD_FEEDBACK_URL` is set. Unknown addresses show `src/app/not-found.tsx`, and `src/app/opengraph-image.tsx` draws the link preview image.

`/research` lists summer research programs for undergraduates, soonest deadline first. The list is `src/lib/research-programs.ts`, kept by hand: it uses no scraper or database. A program drops off when its deadline passes. Before adding or changing one, read its deadline on the program's own page, leave out what the page doesn't say, and update `RESEARCH_CHECKED`. Redo the whole list each December, when most programs post their dates.

`src/app/robots.ts` asks search engines to skip filter links, account pages and `/api/`, and asks a few heavy crawlers to stay away. Each filter combination is its own address, so without this a crawler could use up the hosting plan. Crawlers can ignore the file: if Vercel's usage page shows a jump, block that crawler's user agent in the Vercel Firewall.

Import `Link` from `@/components/app-link`, not `next/link`: it turns off background loading of linked pages, which would add one or two server renders to every page view.

The job list, sign-in page and header get the Supabase browser client through `loadClient` in `src/lib/supabase/lazy-client.ts`, so it downloads only when someone signs in, saves something or is already signed in. `next.config.mjs` stops other sites from showing this one in a frame.

## Company icons

The feed, tracker and company settings use the same local icons. Match the employer name in `src/lib/company-domains.json` to a verified company domain. Avoid guessing from recruiting links because multiple employers use the same job boards. Unknown names and image errors fall back to initials.

From `site/`, run `node scripts/company-icons.mjs` to download missing PNGs from Google's favicon service. The script uses Sharp from the Next.js installation. Use `--refresh` to update existing assets. Inspect new icons for placeholders and contrast, then run `npm test` and include the PNGs in `public/companies/` with the mapping. The build fingerprints the PNGs, so replacing an icon and rebuilding gives browsers a new URL. Company icons and Next.js's hashed JS, CSS, and fonts are cacheable for a year. The browser loads company icons from the site.
