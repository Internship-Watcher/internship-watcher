# Building and releasing

How a change gets from an idea to the live site: branches, tests, guides, versions and releases. What the code does is in [`README.md`](README.md) and the guides it links to.

## Branches

| Branch | What it holds |
| --- | --- |
| `main` | What is live. Vercel, the pipeline, the alert sender and the laptop all run from it |
| `dev` | Finished work waiting for the next release |
| `sai-dev` (Sai), `avy-dev` (Avy) | Each developer's own work |
| Feature branches | One change each, made from your own branch and deleted once merged |

- Every branch has the same files and guides. A change, and its guide, is on `dev` first and reaches `main` with the next release. So `main`'s guides describe what is live.
- Work moves one way: feature branch → your branch → `dev` → `main`, except an [urgent fix](#releasing). If only part of your branch is ready, open the PR to `dev` from a `promote/<name>` branch.
- `main` and `dev` are protected: an approval, a code owner's review and a passing `test` check. Nobody pushes to them directly.
- Merge PRs with a **merge commit**, not squash, so branches built on each other stay in step.
- After a release, GitHub shows `dev` as behind `main` by the release's merge commit. No code is missing.
- Planning docs (`sai_docs/`, `avy_docs/`) stay on each developer's machine. `.gitignore` keeps every top-level `*_docs/` folder untracked. Don't force-add them or link to them from tracked docs.

## Making a change

1. **Branch** from your own branch. Keep it to one change; a small PR gets a real review.
2. **Test first.** For a bug, write a test that fails because of it, then fix it until the test passes.
3. **Update the guide in the same branch,** including for changes made after review. Put each fact in one place and link to it.

   | You changed | Update |
   | --- | --- |
   | The pipeline, sources, filters or `config.json` | [`README.md`](README.md) |
   | The website, its settings or hosting | [`site/README.md`](site/README.md) |
   | The Workday laptop | [`laptop/README.md`](laptop/README.md) |
   | The alert Worker | [`internship-pinger/README.md`](internship-pinger/README.md) |
   | Job alerts | [`sender/README.md`](sender/README.md) |
   | A rule that AI sessions must follow | [`CLAUDE.md`](CLAUDE.md) |
   | How we build, test or release | This file |
   | What the site stores about people | The [privacy page](site/README.md#public-pages) |

4. **Add a line to [`CHANGELOG.md`](CHANGELOG.md)** under **Unreleased** for anything a user or an operator would notice: a feature, a fix, a source, a setting or a migration. Put it under Added, Changed, Fixed or Removed. Changes to guides or tests alone don't need one.
5. **Run the [checks](#checks)** for the parts you touched.
6. **Open the PR.** Say what changed and why, how you tested it, and anything to do by hand.

This repository is public. Keep passwords, personal details and unfixed security problems out of code, commits, PRs and issues.

### Database changes

- Add a new file to `supabase/migrations/`, named so it sorts after the last one. Never edit one that has been applied.
- The migration usually goes live before the code. The code already on `main` must keep working with it.
- Add database tests, and run `scripts/db_test.sh`.
- For a query that runs often, time it with about three times today's jobs. Fall is much busier than winter.
- Write the migration and when to apply it in the **Rollout** line in `CHANGELOG.md`.

### New features and sources

- Put a risky feature behind a switch that is off by default, and turn it on in its own small PR. `new_grad` was released this way.
- Check a new company board with [`verify_boards.py`](README.md#finding-new-boards) first. Check how many jobs a new list adds that we don't already have.
- Stay inside the free plans. See the [download limit](README.md#download-limit) and the website's [load check](site/README.md#free-plan-load-check).

## Checks

GitHub runs these on every PR. Use Python 3.12 or newer and Node 22.18 or newer (22.x).

```bash
pip install -r requirements.txt -r requirements-dev.txt
npm ci --prefix site
npm ci --prefix sender

# Pipeline, laptop and database
python3 -m unittest discover -s tests -v
scripts/db_test.sh
ruff check .
pyright
gitleaks git --redact --no-banner --verbose .

# Alert Worker and job alerts
node --test internship-pinger/worker.test.js
npm test --prefix sender
site/node_modules/.bin/tsc -p sender
site/node_modules/.bin/eslint --config site/eslint.config.mjs sender/*.ts site/src/lib/alert-match*.ts
```

- **Website:** the commands are in [`site/README.md`](site/README.md#checks).
- `scripts/db_test.sh` starts a temporary local PostgreSQL 17, the version GitHub uses, applies the migrations and access rules, and runs the Python tests with the database ones included. Install PostgreSQL 17 first.
- `pre-commit install` runs `ruff` and `gitleaks` on staged files. `brew install gitleaks` installs it on a Mac.

## Testing before a release

**Today:** `dev` has no hosted copy, because a preview would use the live database. So before a release:

- All the checks pass on `dev`.
- Try website changes on your computer. [A local site](site/README.md#run-it-locally) uses live accounts, so use a test account.
- Never run `pipeline.py` against the live database. Use a local one.
- Try new migrations, in order, on a local database that already has the older ones.

**Planned:** a test site that runs `dev` with its own database, with alerts off. Once it exists, a normal change stays on `dev` for about a week of real use before its release. Urgent fixes don't wait. This section gets its setup steps when it's built.

## Versions

A version is `MAJOR.MINOR.PATCH`, such as 1.3.0. Pick it by the biggest change since the last release, and set the numbers after it back to 0.

| Raise | When | From 1.3.0 |
| --- | --- | --- |
| **Patch** (small) | Only fixes, or library updates. Nothing new to use or set up | 1.3.1 |
| **Minor** (medium) | A new feature, source, page, setting or switch, or something removed from the site | 1.4.0 |
| **Major** (big) | An existing setup stops working until someone changes it: `config.json` keys, saved state formats, or the secrets the workflows need | 2.0.0 |

- A migration doesn't decide the number. What it's for does.
- If it's a close call, pick the bigger number.
- The version lives in `CHANGELOG.md` and the Git tag. The `version` in the `package.json` files isn't used.
- A published tag never moves. If a release is wrong, fix it in the next patch.

## Releasing

A release is a PR from `dev` to `main`. Merging it puts the change live.

**When**

- **Normal changes:** when `dev` holds something worth shipping and it passes [testing](#testing-before-a-release). There's no fixed day. Small, frequent releases are easier to check and undo.
- **Something live is broken:** right away, with only the fix, as a patch. If `dev` holds work that isn't ready, branch the fix from `main`, open its PR to `main`, and merge `main` back into `dev` through a PR.
- **Guides or tests only:** these wait for the next release and don't get a version of their own.
- Release when someone can watch the site for the next hour.

**1. Prepare, in a PR to `dev`**

- In `CHANGELOG.md`, rename **Unreleased** to `## [1.4.0] - YYYY-MM-DD`, and add an empty **Unreleased** above it.
- If it has something people would notice, add an [announcement](#announcements).
- Read its entries against the changes since the last tag (`git diff v1.3.0..dev --stat`), and check that the guides match.
- Make sure the **Rollout** line lists every migration in order, and anything to turn on or deploy by hand.

**2. Release**

1. Open the PR from `dev` to `main`, titled `Release 1.4.0: <what's in it>`. Copy the rollout steps into it.
2. Apply the migrations in Supabase, in order and between pipeline runs, unless the rollout line says to wait until after the merge. Each one runs once.
3. Get the approval and merge with a merge commit.

**3. Check that it works**

- **Pipeline:** the next **Supabase Job Pipeline** run passes, and its `Sources:` line shows no new failures.
- **Website:** Vercel finished deploying. The list, a search and the changed pages work.
- **Alert Worker:** if `internship-pinger/` changed, [deploy it by hand](internship-pinger/README.md#setup-and-deploy) after that pipeline run. Merging doesn't deploy it.
- **Laptop:** it updates itself on its next run, within 30 minutes.

**4. Tag it**

Once it works, tag the release's merge commit on `main` and publish the notes from `CHANGELOG.md`:

```bash
v=1.4.0
git fetch origin main
git show origin/main:CHANGELOG.md | awk -v h="## [$v]" 'index($0,h)==1{p=1;next} p&&/^## \[/{exit} p' > notes.md
gh release create "v$v" --target "$(git rev-parse origin/main)" --title "$v" --notes-file notes.md --latest
rm notes.md
```

Check that `origin/main` is still the release's merge commit first. An owner approves the version number. Then merge `main` into your own branch.

### Announcements

To tell people on Discord about a release, put an `### Announcement` section first in its part of `CHANGELOG.md`, in plain words for people who use the site. Publishing the release posts that text in `#announcements`. Without the section, nothing is posted.

- Use one for a new feature, or a fix people would notice. Skip small wording changes and internal work.
- Keep it under 2,000 characters. Mentions such as `@everyone` don't ping anyone.
- It posts when the release is published. To fix a mistake, post a correction; editing the release doesn't change Discord.
- If the **Announce release** run fails, check the channel before running it again, so the message isn't posted twice.

The webhook link is the `DISCORD_ANNOUNCE_WEBHOOK` secret in GitHub's `announcements` environment, which only `v*` tags can use. Anyone with the link can post in the channel. If it leaks, delete the webhook in Discord and save a new one.

## Undoing a release

1. **Website only, and urgent:** use Instant Rollback in Vercel to bring back the previous version. The free plan only goes back one. Later merges may not go live until you promote a new deployment in Vercel, so check after the fix.
2. **Everything else:** open a PR that reverts the release, or turn the feature's switch off in `config.json`. The pipeline and the laptop use it on their next run.
3. **Alert Worker:** `npx wrangler rollback` from `internship-pinger/`.
4. **Database:** migrations aren't undone by a revert. Write a new one that fixes the problem.

Read the release's Rollout line and [Troubleshooting](README.md#troubleshooting) first, since older code can't always read newer saved data. Record the fix as a new patch version.
