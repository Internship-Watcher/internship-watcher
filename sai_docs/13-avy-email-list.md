# Running list: next email to Avy

Add items as they come up. Move them to "Sent" with the date when they go out.

## To send

0. **Please invite Sai to the Cloudflare account** (Manage Account → Members → Invite, `saisurya.sreedhar@gmail.com`, Administrator or Workers edit). Then Sai can fix the Worker himself (item 2) and own the status page and heartbeat. Until then Sai is starting a pipeline run every 10 minutes by hand (from his account; it stops itself once the Worker's runs come back). Before that started, the pipeline had **no runs from 19:17 to 22:25 UTC Dec 14**: GitHub's own schedule didn't fire either.
0b. **Write access on `internship-watcher-discord`.** Sai only has read access there, so he can't fix the bot (Chroma 404 since Dec 1 / issue #6, the old pinger copy, stale docs) except through a fork. Write access, or move it into the org too?
0c. **Heads-up: down alerts will email you too.** Sai's alerts PR adds a healthchecks.io heartbeat from the Worker; if the Worker or pipeline stops, it emails both of us (plus Discord). OK to use your email?
0d. **Your 2 probe workflows** ("checkout v7 probe" and "Workday probe", from your Nov 25 pushes on branches that are now deleted). The files aren't on any branch anymore; GitHub just keeps listing them. Sai disabled both; nothing deleted. OK to leave them disabled, or do you still need them?
1. **Org rename.** The org address is `Intership-Watcher` (typo). Renaming it to `Internship-Watcher`, so the repo becomes `github.com/Internship-Watcher/internship-watcher`. Old links redirect, but update your local remote: `git remote set-url origin https://github.com/Internship-Watcher/internship-watcher.git`. *(Status: renamed Dec 14, 19:17 UTC. Old links redirect.)*
2. **The repo move broke the 10-minute pipeline runs.** Since the move (about 18:20 UTC Dec 14) the Cloudflare Worker still dispatches the old name `avyukthNarra/-internship-watcher`, and dispatches don't survive GitHub's redirect. The bot repo still gets dispatched. The pipeline only runs on GitHub's own schedule (about twice a day) until it's fixed; Sai started manual runs to cover the gap. Needed in Cloudflare (whoever has the login):
   - set `TARGETS` to the new repo name (`Internship-Watcher/internship-watcher:pipeline.yml,avyukthNarra/internship-watcher-discord:watch.yml`)
   - check `GH_PAT` can dispatch the org repo; a fine-grained token owned by your personal account probably can't, so make one owned by the org
   - **PR #32** (https://github.com/Internship-Watcher/internship-watcher/pull/32) updates the Worker defaults, its tests and the docs to the new name; please review. The same change is on PR #30.
3. **CODEOWNERS (done).** Org owner isn't the same as code owner, so Sai merged **PR #33** (https://github.com/Internship-Watcher/internship-watcher/pull/33) adding `@Saibot913` for `/.github/` using a temporary "Organization admin" bypass on the Protect main ruleset, then removed the bypass right away (checked: rules are back to 1 approval, code-owner review, the `test` check and no bypass). Now either of us can approve the other's `.github/` changes. Sai can approve #29 once #30 is merged into it.
4. **Two-tab watch test (your question 2).** Two tabs, same browser, watch on with desktop alerts: a new Skydio role produced **one** notification, not one per tab, and the page kept "Watching search". A restarted watch treats roles that already exist as its baseline, so only roles that arrive after it starts alert (by design). Not tested yet: two different signed-in accounts on one browser.
5. **Windows Workday laptop (done).** Sai repointed its checkout to the new URL over Tailscale on Dec 14; its next pull worked.
6. **New PRs #34–#38** (stacked on #30/#29 via base `sai-dev`, so each shows only its own diff; retarget to `main` after #29 merges):
   - #34 alerts with retry + all-clear + independent healthchecks.io heartbeat (emails both of us if the Worker dies). Needs Cloudflare setup: `INCIDENTS` Durable Object, `PIPELINE_HEALTH_TOKEN`, `HEALTHCHECK_URL`.
   - #35 Workday: stop closing live jobs on capped boards (9 were wrongly closed); laptop confirms removal first. New migration.
   - #36 close SimplifyJobs/vanshb03 jobs their feed marks closed (296 + 111 right now, all `active: false` in the feeds; Jobright excluded).
   - #37 site hardening: rate limits, DB size limits, keeps serving last good feed when a run fails. New migration.
   - #38 pipeline honors Retry-After (audit: no rate limiting in the last 50 runs).
   Coming later: status page (Cloudflare), cross-source duplicates, site analytics.

## Sent

- **Dec 14:** reply to "INTRN PR #29 — review before merge and Discord next steps": PR #30 link, answers to your 3 questions (mobile test passed), and asks for code owner, Vercel hosting, Dependabot alerts, deleting the 3 ghost queued runs, and the legacy bot questions.
- **Dec 14 (by text, from Avy):** Sai added as org owner; repo moved to the org.
