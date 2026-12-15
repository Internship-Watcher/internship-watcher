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

## Useful commands

```sh
scripts/db_test.sh                       # local Postgres: schema + RLS tests + DB tests
python -m unittest discover -s tests -v  # full suite (DB tests need TEST_DATABASE_URL)
DATABASE_URL=... python pipeline.py      # one pipeline run against Supabase
```
