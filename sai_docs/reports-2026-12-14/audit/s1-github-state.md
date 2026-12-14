# S1 GitHub state audit (2026-12-14, read-only)

## Action items for Sai

1. **PR #29 has zero reviews and zero comments; nobody is requested as reviewer.** Why: ruleset needs 1 approving review plus CODEOWNER review, because the PR touches `.github/workflows/{postings,test,website}.yml` and CODEOWNERS gives `/.github/` to `@avyukthNarra`, who is also the PR author. Authors cannot approve their own PR and the ruleset lists no bypass actors, so Avy likely needs a second reviewer or an owner-side ruleset change; Sai (write role) can give the 1 general approval but is not a code owner. Urgency: high if you want it merged; decide who reviews.
2. **Your frontend-sai has 13 commits that are not on Avy's frontend-redesign (PR #29 head).** Why: they will not appear in the PR until pushed. Avy has pushed nothing new that you lack (reverse log is empty), and the merge into origin/frontend-redesign is a clean fast-forward-equivalent with no conflicts. Per memory, no pushes or PRs until Sai says, so this is your call. Urgency: medium.
3. **Legacy repo issue #6 "Source down: Chroma (ashby:trychroma)" is open** (bot-created 2026-12-01). Why: stale auto issue; main-repo commits (Chroma keyword fixes) suggest it may be resolved. Sai has no triage rights on the legacy repo, so Avy must close it. Urgency: low.
4. **Dependabot alerts are disabled in both repos** (API returns 403 "disabled"); only version-update PRs run. Why: no vulnerability alerts. Needs repo admin (Avy) to enable. Urgency: low-medium.
5. **Temporary workflows still present**: `checkout v7 probe (temporary)` and `Workday probe (temporary)`. Why: clutter, cleanup candidates; the Workday probe could be a stray if Workday is laptop-only. Urgency: low.
6. Nothing blocks the production pipeline: see section 4.

## 1. PR #29 (frontend-redesign -> main)

- Title: "INTRN: speed up the feed, add personalized recommendations and improve listing freshness". Author avyukthNarra, open, not draft, created 2026-12-02, last updated 2026-12-13T22:42Z. Head `fd17d5f8`.
- mergeable: MERGEABLE (no conflicts with main; `git merge-tree origin/main origin/frontend-redesign` is clean). mergeStateStatus: **BLOCKED**. reviewDecision: **REVIEW_REQUIRED**. requested reviewers: none.
- Size: 358 files, +9014 / -436, 28 commits (cc26b2f5 on 2026-12-02; 16664876 through fd17d5f8 are Dec 12-13). Commits since Dec 13: 3c0bcdd3, d9664611, c4a3fb14, 0ad764e2, a937929b, a676b67b, 6cdb9205, 07719f53, 2169c9f6, fd17d5f8 (10 commits, Dec 13 17:23Z to 22:42Z).
- Checks on head fd17d5f8: `test` (Tests) SUCCESS, `db` (Tests) SUCCESS, `website` (Website) SUCCESS x2 (two website jobs/events). No failures. Only `test` is a required check; `db` and `website` are not required. Last failure on this branch was 2026-12-02 (old).
- Reviews: none. Issue comments: none. Inline review comments: none. Nothing unanswered or addressed to Sai.
- Files under `.github/`: postings.yml, test.yml, website.yml (triggers CODEOWNERS review).

### frontend-sai vs origin/frontend-redesign (after `git fetch origin`)
- `origin/frontend-redesign..frontend-sai` (13 commits Sai has, Avy's branch lacks): 858d76fc, 31babdde, 8f6dfe12, 5d6ea0c2, aaec8b43, 3a843abb, 3afb2549, 8c05ab98 (merge pr29-fixes), 56926bab, 3edb5c44, 066a0270, d985e5a4, 53fa0f3e. Diff vs origin: 20 files, +314/-50.
- `frontend-sai..origin/frontend-redesign`: empty. Avy has pushed nothing Sai hasn't merged; origin tip fd17d5f8 is Avy's last commit (2026-12-13).
- `git merge-tree --write-tree frontend-sai origin/frontend-redesign`: clean (tree 3b59f3cd), no conflicts. frontend-sai is a strict superset.

## 2. Other open PRs and issues

- `-internship-watcher`: only PR #29 open; 0 open issues. No open Dependabot PRs.
- `internship-watcher-discord`: 0 open PRs; 1 open issue #6 (above).
- Waiting on Sai: only PR #29 review/decision.

## 3. Protection, environments, secrets, Dependabot

Both repos have identical ruleset "Protect main" (active, created 2026-11-24/25): block deletion, block non-fast-forward, PR required with 1 approval, stale reviews dismissed on push, **code owner review required**, last-push approval not required, thread resolution not required, merge/squash/rebase allowed, required status check `test` (non-strict). No bypass actors listed in main repo ruleset. Classic branch protection: none (404). CODEOWNERS in both: `/.github/` and itself belong to `@avyukthNarra`.

Sai permissions: main repo `write` (push/triage, no admin); legacy repo `pull` only (no push, cannot read secrets/vars).

Environment `production` (both repos): deployment branches restricted to custom policy `main` only; no required reviewers or wait timer. 

Secret/variable names (names only):
- Main repo, repository-level secrets: none listed. Repository variables: none. Production environment secrets: APPLIED_CHANNEL_ID, DATABASE_URL, DISCORD_BOT_TOKEN, DISCORD_WEBHOOK_URL, DISCORD_WEBHOOK_URL_TOP, NOTION_PARENT_PAGE_ID, NOTION_TOKEN, STATE_DEPLOY_KEY. Production environment variables: none. (CLAUDE.md mentions `PERSONAL_WEBHOOKS_JSON`; it is not among the listed secret names; verify it is still needed. DISCORD_BOT_TOKEN/NOTION_*/STATE_DEPLOY_KEY in the pipeline repo look like legacy leftovers since the bot moved to the other repo.)
- Legacy repo: could not read (403, needs admin).

Dependabot: alerts disabled in both repos. Dependabot PRs 5-8 in the main repo were all already MERGED on 2026-11-25, including **#8 requests 2.32.5 -> 2.34.2**, setup-python 7, setup-node 7, checkout 7. So there is nothing to merge; the requests bump is already in main. Legacy repo has no Dependabot PRs.

## 4. Pages and deployments

- GitHub Pages: not enabled in either repo (404, has_pages false).
- Deployments: only `production` environment on `main`, created every 10 minutes, latest 2026-12-14T16:40Z in both repos (they are workflow runs of the pipeline and bot, not website deploys). No website/preview deployment exists; the site hosting is outside GitHub.
- Latest runs (all conclusion success, event `workflow_dispatch`, so the Cloudflare pinger is working): Supabase Job Pipeline and Internship Watcher, every 10 min through 16:40Z. Last failures: legacy bot 2026-12-01, main Tests 2026-12-02.
- Workflows in main repo: checkout v7 probe (temporary), Supabase Job Pipeline, Source Doctor, Tests, Website, Workday probe (temporary), Dependabot Updates. Legacy: Source Doctor, Test Ping, Tests, Internship Watcher, Dependabot Updates.

## Caveats
- Could not read legacy repo secrets, ruleset bypass details beyond main repo's empty list, or Dependabot config (admin scope needed).
