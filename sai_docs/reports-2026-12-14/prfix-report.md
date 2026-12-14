# PR #29 non-frontend fixes

Branch: `pr29-fixes` (based on `frontend-sai`). Four local commits:

- `53fa0f3e` Monitor website postings refresh
- `d985e5a4` Correct website rollout order
- `066a0270` Deduplicate Cursor and tighten Chroma matching
- `3edb5c44` Document postings monitoring and keyword fixes

The pinger monitors `postings.yml` without dispatching it, reports failures and successes older than 14 hours on its hourly reminder, and retains existing pipeline and watch behavior. Existing `TARGETS` overrides must include `avyukthNarra/-internship-watcher:postings.yml` to monitor it. The rollout now specifies merge, both migrations, refresh on main, `npm run verify:postings` in `site/`, then the Supabase source setting and redeployment.

The config retains `Anysphere` and `Chroma`, one default entry each. `Anysphere` matches `Cursor (Anysphere)` without the broad `Cursor` keyword. `Chroma` is retained with exact company-name matching to avoid matching unrelated names such as `Chroma Color Corporation`. Both live configured JSON feeds (SimplifyJobs and vanshb03, checked 2026-12-14) had no company names containing Cursor, Anysphere, or Chroma, including inactive entries; current feed aliases cannot be verified. A future feed entry named only `Cursor`, or a Chroma alias beyond the exact name, will not match and needs review if encountered.

`watcher.company_matches` now lowercases **every supplied keyword** before matching, as it already did company names. Thus mixed-case keywords now match case-insensitively even when callers do not pre-normalize them (including destination routing). All keywords except `chroma` retain their word-boundary substring behavior; `chroma` matches only the complete company name, ignoring case and surrounding whitespace. This also affects custom configurations containing that keyword.

Test-first evidence: before the pinger change, the new tests failed because there were two defaults rather than three and postings was dispatched and flagged stale after 839 minutes. Before the config change, `test_cursor_and_chroma_use_one_specific_default_each` failed with four relevant entries instead of two. Before the matcher change, `test_company_matching_handles_keyword_case` failed because `company_matches("Chroma", ["Chroma"])` returned false; `test_chroma_does_not_match_other_company_names` failed because `company_matches("Chroma Color Corporation", ["chroma"])` returned true.

Final validation: `python3 -m unittest discover -s tests -v` passed (database tests requiring `TEST_DATABASE_URL` skipped); `node --test internship-pinger/worker.test.js` passed all 12 tests. No changes under `site/` or `supabase/`, no push, deployment, database writes, or GitHub comments.
