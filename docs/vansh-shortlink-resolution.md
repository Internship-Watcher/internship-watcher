# Vansh shortlink identity resolution

## Pipeline behavior

`pipeline.py` resolves `go.vansh.nyc/<id>` URLs for `vanshb03:` jobs before
`db.upsert_jobs` calculates their canonical `job_identity`. The feed view then
combines exact identities as it already does for board and Simplify copies.
Titles, locations, or season labels do not need to agree when the URL identity
is exact. Job IDs remain unchanged, so saved/applied history is not deleted.

- `shortlinks.py` issues HEAD to the fixed HTTPS shortlink host. A 200, 405, or
  501 response permits one streamed GET fallback; it reads headers, not HTML.
- Redirect following is manual: at most three short-domain hops, stopping at
  the first public HTTP(S) target. The external ATS page is **not fetched**.
  Look-alike hosts, credentials, unusual ports, malformed URLs, and private
  target addresses are rejected. DNS checks narrow exposure but do not pin DNS.
- Each call starts at most **40 HTTP requests**, at least **0.5 seconds apart**,
  within **60 seconds**. Connect/read timeouts are 3/5 seconds; an in-flight
  request or DNS lookup can finish after the starting window. GETs and extra
  hops count against the same request budget.
- Successful targets are cached indefinitely by case-sensitive shortlink ID in
  the existing private `state_docs` value named `vansh_shortlinks`. Failures
  retry after 24 hours. A 429 pauses all new resolutions across runs, honoring
  numeric/date `Retry-After` within a 1–24 hour cooldown. Cached hits still work.
- Discovery rows take priority. Remaining budget backfills stored shortlinks
  first seen in the website's last **45 days**, including closed copies. Only
  their URL and identity change: no reopening, timestamp reset, or ID change.
- Unresolved links retain the original URL and the view's previous conservative
  fuzzy fallback. A successful resolution bypasses that heuristic.
- The cache is saved before job writes and only when changed. A cache/database
  error fails the pipeline rather than silently discarding durable state.
  A crash before that save can repeat an HTTP lookup on the next run; this is
  not an exactly-once network guarantee. The workflow already serializes runs.

The resolver needs no new dependency, secret, or table. The branch’s fuzzy
fallback view is migration `20261214000500_vansh_feed_dedup.sql`, ordered after
the latest `origin/dev` migration; apply it before deploying this branch.
The cache belongs in `state_docs`, **not** a repository JSON file. Successful
IDs are assumed stable; operators would need to invalidate a cached entry if
the upstream maintainer repointed an existing ID.

## Feed-close branch compatibility

Release PR #36 is authoritative. Its feed-close implementation replaces the
branch’s earlier `7ad0f3e3` / `7f1aaed2` implementation: explicitly inactive
listings close immediately on valid snapshots; missing listings need 24-hour
confirmation, and Jobright’s rolling window is excluded.
Resolving URLs cannot close jobs removed or made inactive in an aggregate
feed, and it does not replace the raw presence IDs or small-snapshot guard.
The existing `20261201000000_feed_close_visibility.sql` migration keeps a
closed feed copy from hiding an open copy while retaining authoritative
direct-board closure. The subsequent
`20261214000500_vansh_feed_dedup.sql` retains fuzzy fallback for unresolved
shortlinks. The feed-close migration and code match `origin/dev`; the redundant older
implementation was discarded during the merge. The fallback view preserves
#36’s visibility and earliest-discovery semantics.

Local PostgreSQL tests cover exact merges with different metadata, merged
terms/earliest dates, closed-board suppression, closed-feed visibility,
backfill without reopening/redating, and private cache/health separation.

## Public-data measurement (refreshed 2026-12-15 UTC)

Read the public `feed_jobs` REST API with the committed publishable key, using
its 45-day window and stable pagination. Read the public Vansh and Simplify
feeds for fixtures. No production database connection or write was used.

- Public sample: **5,536 rows**, including **639 Vansh shortlinks**.
- Resolved: **639/639**; **319 cross-source duplicate sets** (319 redundant rows).
- Previous fuzzy matching left **179** of those confirmed duplicate sets;
  exact resolution leaves **0** of those sets.
- Existing fuzzy view: **5,380** displayed rows; resolved view: **5,217**.
  Its 156 fuzzy matches included 16 pairs whose resolved identities differ;
  exact resolution stops relying on those metadata-only matches.

The counts were independently checked by loading the public sample into an
isolated local PostgreSQL 17 database and querying the actual migrated view
before/after updating URL identities: **5,380 → 5,217**. The initial scan resolved 716 shortlinks in successive bounded batches; the
refresh reused that cache and resolved 34 additional IDs. All 639 shortlinks
in the refreshed sample are resolved (the cache contains 750 IDs overall).
This was not one unbounded pipeline run. These are snapshot results, not proof that all real-world
duplicates are gone: different ATS URLs, unrecognized redirect chains, and
postings outside the public 45-day sample can still represent the same role.
The sample is not directly comparable to the December 1 215-row audit.

Raw public samples, resolution cache, measurement scripts, and test logs stay
in the Pane scratch directory; none are runtime files committed to the repo.


## Feed-view performance regression check

The fallback migration aggregates terms, earliest discovery, and visibility
once per identity and matched group. Preferred rows retain the previous
ordering. Narrow hash prekeys accelerate internal joins/sorts, with full
identity comparisons retained so collisions cannot combine jobs. Unmatched
identities reuse their identity aggregate; only fuzzy matches need a group
aggregate. Materialized group summaries prevent repeated wide-CTE rescans.
An anonymous `EXPLAIN` regression test rejects per-row job/CTE aggregate
subplans without relying on machine-dependent timing assertions.

The supplied local PostgreSQL benchmark uses 16,608 rows: the 5,536-row public
sample copied three times, one open and two closed copies. It returns 5,217
rows with both the release view and optimized resolver view.

| Query | Release view | Initial fallback view (review measurement) | Fixed fallback view |
| --- | ---: | ---: | ---: |
| Full-count query, ordered by first_seen | 0.09s | 13.47s | 0.22s |
| First page, ordered by first_seen, limit 50 | 0.16s | 26.57s | 0.21s |

The first page is about 1.3× the release baseline. Full-count remains about
2.4× the simpler release view, slightly above the approximate 2× goal; it must
still evaluate season-aware fuzzy candidates. These are local timings, not a
production latency guarantee. An anonymous-role benchmark was also checked.
On the unexpanded public sample, fetching all 5,380 rows as `anon` produced
identical columns **and ordering** to the original fallback view (5.952s versus
0.101s in the semantic-equivalence check).
