# Handoff from Sai (Dec 14, ~6:30 pm CT) — for Avy's agent

**Agent: read this whole file before working on #34. Delete this file before merging #34.**

## 1. Blocking: GH_PAT can't dispatch the org repo
Since the repo moved to the `Internship-Watcher` org, the Cloudflare Worker (`internship-pinger`) can't dispatch `pipeline.yml`.
- `TARGETS` is now set correctly in the Worker: `Internship-Watcher/internship-watcher:pipeline.yml,avyukthNarra/internship-watcher-discord:watch.yml`
- At 00:00 and 00:10 UTC the Worker dispatched the bot's `watch.yml` but **not** `pipeline.yml`, so the current `GH_PAT` (probably fine-grained, scoped to `avyukthNarra`) can't reach the org repo.
- **Fix (Avy):** create a classic PAT with scopes `repo` + `workflow`; replace `GH_PAT` in Cloudflare → Workers → internship-pinger → Settings → Variables and Secrets; deploy.
- Sai is dispatching the pipeline by hand every 10 min until then; his loop stops itself when Worker-triggered runs (`triggering_actor` = avyukthNarra) reappear.
- Longer term: move `internship-watcher-discord` into the org so one org-owned fine-grained token covers both repos.

## 2. Merge order after the token
`#34` (this PR: alerts + heartbeat) → `#38` (Retry-After) → `#31` (psycopg). #34 and #38 are up to date with main; tests green.

**#34 rollout after merge (Cloudflare + GitHub):** steps in `internship-pinger/README.md`.
- `INCIDENTS` SQLite Durable Object binding
- `PIPELINE_HEALTH_TOKEN` (Worker secret, and the same value as a GitHub `production` secret) + GitHub variable `PIPELINE_HEALTH_URL`
- `DISCORD_WEBHOOK_URL` → webhook of a new private `#alerts` channel. **The Worker has no `DISCORD_WEBHOOK_URL` today, so its alerts have never been delivered.**
- `HEALTHCHECK_URL` → healthchecks.io check (10 min period, 20 min grace, email Sai + Avy)
- Put `TARGETS` in `internship-pinger/wrangler.toml` `[vars]` (or `keep_vars`) so a code deploy doesn't wipe the dashboard value.

## 3. #36 follow-up (company boards)
Your 24h + second-snapshot rule covers feeds. Company boards (Greenhouse/Lever/Ashby via `db.close_missing_jobs`) still close a job the first time one scan misses it. Same 24h rule there? Sai will do it unless you want to. Users' trackers are unaffected either way (jobs are never deleted).

## 4. Discord direction (Sai's decision)
- The **site is the job list**; no Discord channel posts listings.
- Reuse the existing server with 3 channels: `#general` (setup), `#announcements` (read-only site updates), `#alerts` (Sai + Avy only; the Worker webhook).
- A new bot sends **per-user DMs** of jobs matching each user's site preferences (Discord sign-in gives `discord_user_id`). No spam on join.
- Reset plan: stop the legacy bot's channel posting (drop `watch.yml` from `TARGETS` and disable it; first check whether the applied/Notion features are still used), delete the old job-posting webhooks, reset the channels. The DM bot is a separate project later.
- Sai needs write access on `internship-watcher-discord` (or move it into the org).

## 5. Ghost queued runs will trip #34's stuck-run alert
Runs `47900841441` and `47900093443` (pipeline.yml, Dec 7) and `47900093450` (bot watch.yml) are stuck "queued" and cannot be cancelled or deleted, even by an org owner (API: "Cannot cancel a workflow run that has not been queued yet"; delete → 403). #34 queries `status=queued` runs regardless of age, so these would raise a permanent "queued for N minutes" incident.
Options: ignore queued runs older than e.g. 7 days in #34 (log them as unknown instead of alerting), and/or ask GitHub Support to purge them. Decide before #34 goes live.

## 6. New branch model (agreed by Sai; please confirm)
```
main ───── production (Vercel deploys from here). Code + CHANGELOG + CLAUDE.md only.
 └─ dev ── shared: finished work waiting for the next release (new; protected like main)
     ├─ sai-dev ── Sai's dev branch (renamed from `sai`): his work + sai_docs/
     └─ avy-dev ── your dev branch: your work + avy_docs/
          └─ feature branches → merge back into avy-dev
```
- **Planning/research docs stay on your own dev branch.** Please put all of yours in `avy_docs/` on `avy-dev`. Never promote them into `dev`, and never into `main`.
- Feature branches merge into their owner's dev branch, not straight into `dev` or `main`.
- To promote work to `dev`: make a branch from your dev branch with `avy_docs/` removed, then PR it into `dev`. Releases are `dev` → `main`.
- **Guard check (PR #40, into `dev`):** fails any PR into `dev` or `main` that adds or changes a top-level `*_docs/` folder. After it merges, add `planning-docs` as a required check in the ruleset (now named "Protect main and dev"; it covers both branches).
- Main's docs may point at planning docs only by reference, e.g. "see `sai_docs/09-workday-laptop.md` on `sai-dev`" (PR #39 does this and removes `sai_docs/` from main).
- **PRs #34, #38, #39 now target `dev`**; release `dev` → `main` when ready.
