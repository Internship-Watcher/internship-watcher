Thanks Avy, the redesign looks good. I ran it on localhost and the feed, search and tracker all behave well. I found one blocker and a few small things, and I put the fixes in a PR into your branch so you can merge them here: **[PR from `frontend-sai` into `frontend-redesign`: link]**

## Blocker (fixed in that PR)

**Watch search permanently drops matches when more than 100 arrive between checks.**
`api/feed/watch/route.ts` returns the newest 100 hits plus `more`. `search-watch.tsx:48` ignores `more`, and the watch's `startedAt` never advances. The next check returns the same newest 100, all already seen, so match 101 and older never show up or alert. Example: a broad watch left open overnight while the laptop sleeps. The banner says "99+" and gives no hint that anything was lost.

The fix: `/api/feed/watch` now returns matches oldest first after a `(firstSeen, id)` cursor, plus `more` (logic in `site/src/lib/watch-poll.ts`). The client fetches up to 5 pages per check, advances the cursor to the last hit, and sends one desktop notification per batch. If it overflows, it shows "100+ new roles" with a link to the feed. A backlog of more than 5 pages resumes from the cursor on the next check, so nothing is dropped. This also covers the 500-entry `seen` cap re-alerting on long watches. A new watch with more than 100 matches at the start now begins at the newest loaded match, not the server clock, so jobs a cached snapshot hasn't loaded yet aren't skipped.

Found while reviewing, also fixed: pay and sponsorship watches almost never alerted on new jobs. Those filters read the posting index, which is rebuilt twice a day (03:23 and 15:23 UTC), while jobs arrive every 10 minutes, so a job's pay details usually reached the index after the watch cursor had passed it. When the index is newer than the one the watch last saw, `/api/feed/watch` now rechecks matches at or before the cursor since that older index (with an hour of slack), and seen ids prevent repeats.

Tests come first: 150 matches across checks each surface exactly once (both all at once and arriving between checks), the 5-page cap resumes without replay, the starting cursor is covered, and a pay-filtered watch alerts exactly once on a job whose pay details arrive in a later index.

## Smaller fixes (also in that PR)

- The unread banner never cleared when the feed's posted window wasn't 45 days. It compared against `feedHref(filters)`; it now compares against `watchQuery(filters)`, so it clears for any window (tested with a 7d window).
- Pinned Node `>=22.18` (`engines` and `site/.nvmrc`). `npm test` needs it, and every test file fails on 22.15.
- Tracker links now go through `postingUrl()`, like the feed, and show plain text when the link isn't a safe http(s) URL.
- The alert Worker now watches "Refresh website postings": it alerts on failure or when there's no success in 14 hours. It doesn't dispatch that job.
- HANDOFF rollout order is now: merge, apply both migrations, run Refresh website postings on main, `npm run verify:postings`, then set `POSTING_INDEX_SOURCE=supabase` and redeploy.
- Cursor keywords are cut to one (`Anysphere`), and company keywords now match regardless of capitalisation. Before, mixed-case keywords never routed a job to the top channel.
- `rls_test.sql` now checks that anonymous and signed-in users can only read `posting_snapshot`.

## Follow-up, not blocking

None of these need to hold up the merge.

1. Tracker history is capped at 500 events per page (`tracker.ts:36`), so heavy users could see incomplete history.
2. No per-user cap on "Not interested" rows.
3. A failed verify step doesn't roll back a published snapshot.
4. The CSV export has no UTF-8 BOM, so Excel garbles accented names.
5. Ashby job details download the company's whole board on each click.

## Checked and fine

Migration order and RLS (dismissals are isolated per user), no service-role secrets in the client or workflows, the site degrades without crashing if it deploys before the migrations, snapshot expiry, two-tab dedupe, and watch storage scoped per account.

Tests: Python 198 OK (15 database tests skipped locally), alert Worker 12/12, site 117/117 on Node 22.18, with typecheck, lint and build passing. Not yet tested by hand: mobile layout, and live two-tab notifications in a browser.
