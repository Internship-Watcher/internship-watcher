## Summary

Fixes from my review of #29. One blocker (watch search drops matches past 100), a few small site fixes, alert monitoring for the postings refresh, and a stronger database test. Merge this into `frontend-redesign` and #29 picks it up.

## Changes

**Site fixes**
- Watch search no longer loses matches when more than 100 arrive between checks. `/api/feed/watch` returns matches oldest first after a `(firstSeen, id)` cursor plus `more` (logic in `site/src/lib/watch-poll.ts`). The client fetches up to 5 pages per check, advances the cursor to the last hit, sends one notification per batch, and shows "100+ new roles" with a feed link on overflow. A backlog over 5 pages resumes from the cursor on the next check, so nothing is dropped.
- A new watch with more than 100 matches at the start begins at the newest loaded match, not the server clock, so jobs a cached snapshot hasn't loaded yet aren't skipped.
- Additional fix found during review: pay and sponsorship watches almost never alerted on new jobs, because the posting index they read is rebuilt twice a day (03:23 and 15:23 UTC) while jobs arrive every 10 minutes. When the index is newer than the one the watch last saw, `/api/feed/watch` now rechecks matches at or before the cursor since that older index (one hour of slack); seen ids prevent repeats.
- Unread banner clears for any posted window (compares `watchQuery(filters)`, not `feedHref(filters)`).
- Pin Node `>=22.18` in `site/package.json` `engines` and `site/.nvmrc`.
- Tracker links are validated with `postingUrl()` (new `trackerHref` helper); unsafe links render as plain text.

**Monitoring and keywords**
- The alert Worker (`internship-pinger`) watches the "Refresh website postings" workflow: alerts on failure or no success in 14 hours. It does not dispatch it. README and tests updated.
- Cursor keywords reduced to `Anysphere`; company keywords match case-insensitively (no special case for Chroma).
- `HANDOFF.md` rollout order corrected (migrations now come before the merge); `CHANGELOG.md` entries added.

**Database test**
- `supabase/tests/rls_test.sql` checks that anonymous and signed-in users can only read `posting_snapshot`. GitHub's `db` check runs it on Postgres 17.

## Testing

- Python: 198 OK, 15 database tests skipped locally.
- Alert Worker: 12/12 (`node --test internship-pinger/worker.test.js`).
- Site: 117/117 on Node 22.18 (`npm test` in `site/`); typecheck, lint and build pass. `watch-poll.test.ts` covers 150 matches surfaced exactly once (all at once and arriving between checks), the 5-page cap resuming without replay, banner clearing for a 7d window, the starting cursor, and a pay-filtered watch alerting exactly once on a job whose pay details arrive in a later index.
- The `db` check needs this PR on GitHub to run.

## Rollout

Follow the order in `HANDOFF.md`: apply both migrations before merging (in case the host auto-deploys `main`), then merge, run Refresh website postings on main, `npm run verify:postings` from `site/`, then set `POSTING_INDEX_SOURCE=supabase` and redeploy. The Worker change only takes effect once the Worker is deployed; confirm the alert destination first. Nothing was pushed to production.

Follow-ups (not in this PR) are listed in my review comment on #29.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
