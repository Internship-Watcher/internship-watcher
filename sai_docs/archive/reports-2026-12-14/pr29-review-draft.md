## Blocker

**Watch search permanently drops matches when a poll has more than 100.**
`api/feed/watch/route.ts` returns only the first 100 hits plus `more`. `search-watch.tsx:48` ignores `more`, and `startedAt` never advances. The next poll returns the same 100 newest, all already seen, so match 101 and later are never delivered. Example: a broad watch while the laptop sleeps overnight. The banner shows "99+" and doesn't say anything was lost.
Suggested fix: make the poll a cursor. Return matches in ascending `(firstSeen, id)` order after the cursor, advance it from the last hit, and fetch up to about 5 pages per poll. If there are still more, move the cursor anyway and show "100+ new roles" linking to the feed. Send one notification per batch. This also covers the 500-entry `seen` cap re-alerting on long watches.

## Follow-ups

1. Nothing alerts if `postings.yml` fails or stops running. After 48 hours the posting filters silently disappear and closed roles come back. Add it to the pinger's `TARGETS` with a staleness limit of about 14 hours.
2. HANDOFF rollout order: the refresh workflow only runs on `main`, so the order should be merge → apply both migrations → run Refresh website postings → `npm run verify:postings` → set `POSTING_INDEX_SOURCE=supabase`.
3. `rls_test.sql` doesn't assert `posting_snapshot` grants. Only `test_posting_snapshot.py` checks them, and only with `TEST_DATABASE_URL` set.
4. `search-watch.tsx:154`: unread pruning compares `feedHref(filters)` with the watch query, which always uses `posted=45d`. With any other posted window the banner never clears. Compare `watchQuery(filters)` instead.
5. `site` `npm test` needs Node 22.18+ (type stripping). On 22.15 every file fails. Add `engines` or `.nvmrc`.
6. Minor: a failed verify after publish doesn't roll back the snapshot. There's no per-user cap on dismissal rows. Check that `setDismissed` handles a missing table the way `loadDismissals` does.

## Checked and OK
- Migration order and RLS: dismissals are isolated per user, and the snapshot is read-only for anon and authenticated.
- No service-role secrets in the client or the workflows.
- The site degrades without crashing if it deploys before the migrations.
- Snapshot expiry checks.
- Two-tab dedupe through `navigator.locks`; no re-alerts after reload; watch storage is scoped per account.
- "SWE California" search, the wider-window suggestions and Back navigation, reviewed in code.
- Python 196 OK (15 DB tests skipped locally), pinger 11/11, site 110/110, tsc and eslint clean.

Not yet tested by hand: mobile layout, and live two-tab notifications in a browser.
