# Repository cleanup audit

**Scope:** read-only audit of `/Users/saisreed/Desktop/Coding/-internship-watcher`, collected 2026-12-14. No branches, worktrees, panes, or GitHub items were changed. All Git comparisons use the currently cached `origin/main` ref (SHA `12811b6246`); no fetch was run. In the `origin/main...<ref>` count below, the first number is commits only on `origin/main` (behind count), and the second is commits only on the branch (ahead count). “Merged” means the branch tip is an ancestor of cached `origin/main`, not PR state.

## Local branches and worktrees

`git worktree list` reports the following checkouts. Dirty state includes untracked files.

| Local branch / checkout | Ahead / behind vs origin/main | Tip date (subject) | Tip merged into origin/main? | Dirty state | Recommendation |
|---|---:|---|---|---|---|
| `main` — no dedicated worktree (tip checked via ref) | 0 / 0 | 2026-11-30 19:51 -0700 — merge PR #24 | Yes | — | **Keep** — explicitly requested. |
| `sai` — repo root | 0 / 0 | 2026-11-30 19:51 -0700 — merge PR #24 | Yes | **Dirty:** untracked `.vscode/`, `AGENTS.md` | **Keep** — explicitly requested; preserve untracked files. Tracking ref `origin/sai` is 19 commits behind this local branch. |
| `frontend-sai` — `worktrees/frontend-sai` | 28 / 0 | 2026-12-13 16:42 -0600 — frontend/recommendation plans update | No | Clean | **Keep** — explicitly requested. No corresponding origin branch is listed. |
| `frontend-redesign` — remote only; no local branch/worktree | 28 / 0 | 2026-12-13 16:42 -0600 — same tip as `frontend-sai` | No | — | **Keep** — explicitly requested; PR #29 is open. |
| `feed-close` — `worktrees/feed-close` | 4 / 0 | 2026-11-30 23:34 -0600 — raw feed presence fix | No | Clean | **Keep** — explicitly requested WIP; PR #25 is closed. |
| `vansh-dedup` — `worktrees/vansh-dedup` | 10 / 0 | 2026-11-30 23:36 -0600 — changelog migration ordering | No | Clean | **Keep** — explicitly requested WIP; PR #26 is closed. |
| `workday-pages` — `worktrees/workday-pages` | 3 / 0 | 2026-11-30 23:37 -0600 — clear stale truncation on new attempts | No | Clean | **Keep** — explicitly requested WIP; PR #27 is closed. |
| `laptop-alert` — `worktrees/laptop-alert` | 2 / 0 | 2026-11-30 23:40 -0600 — prolonged laptop staleness alert | No | Clean | **Keep** — explicitly requested WIP; PR #28 is closed. |
| `site-dedup` — `worktrees/sai-1` | 0 / 9 | 2026-11-29 22:56 -0600 — one row per job identity | Yes | **Dirty:** untracked `sai_docs/11-status-2026-11-29.md` | **Keep pending review** — PR #24 merged, but the worktree has an untracked document; inspect before any cleanup. |
| `_reserve/b4932458` — `worktrees/_reserve-b4932458` | 0 / 0 | 2026-11-30 19:51 -0700 — merge PR #24 | Yes | Clean | **Delete candidate** — clean reserve branch duplicates `main` at the same commit; approve before deleting. |
| `main-1-1` — this active worktree | 0 / 0 | 2026-11-30 19:51 -0700 — merge PR #24 | Yes | Clean | **Keep for now** — current audit Pane/worktree; it is the active checkout. |
| detached HEAD — `worktrees/sai-1/.pane/scratch/main-site` | 9 / 0 | 2026-11-29 20:29 -0700 — merge PR #21 | Yes | **Dirty:** untracked `site/node_modules` | **Keep pending review** — scratch worktree has untracked content; inspect before any cleanup. |

`git branch -vv` shows `feed-close`, `laptop-alert`, `vansh-dedup`, and `workday-pages` tracking branches as `[origin/<name>: gone]`; the local branches and their worktrees remain present and clean. It shows `sai` as `[origin/sai: ahead 19]`, `site-dedup` as `[origin/site-dedup: behind 8]`; those tracking comparisons differ from the origin/main comparison above. No local `frontend-redesign` branch exists in `git branch -vv`.

## Origin remote branches

The table includes all listed `origin/*` branches from `git branch -r`. The ahead/behind count is relative to cached `origin/main`. “Merged” is ancestry into cached origin/main. PR state comes from `gh pr list --state all --limit 200`.

| Remote branch | Ahead / behind vs origin/main | Merged? | PR state | Recommendation |
|---|---:|---|---|---|
| `origin/avy-dev` | 10 / 43 | No | PR #18 merged (branch-to-main); no open PR | **Keep pending review** — remote tip has 10 commits not in current main despite merged PR #18; review those commits before considering deletion. |
| `origin/cleanup-workday-handoff` | 0 / 8 | Yes | PR #23 merged; no open PR | **Delete candidate** — fully merged and no open PR. |
| `origin/dependabot/pip/requests-2.34.2` | 0 / 64 | Yes | PR #8 merged; no open PR | **Delete candidate** — request bump was merged; see separate Dependabot note. |
| `origin/frontend-redesign` | 28 / 0 | No | **PR #29 open** | **Keep** — explicitly requested and has an open PR. |
| `origin/handoff-2026-11-29` | 0 / 17 | Yes | PR #20 merged; no open PR | **Delete candidate** — fully merged and no open PR. |
| `origin/main` | 0 / 0 | Yes | — | **Keep** — canonical base branch. |
| `origin/pinger-multi-repo` | 0 / 11 | Yes | PR #22 merged; no open PR | **Delete candidate** — fully merged and no open PR. |
| `origin/sai` | 0 / 19 | Yes | PR #19 merged; no open PR | **Keep** — explicitly requested; remote tip is behind current main. |
| `origin/site-dedup` | 0 / 1 | Yes | PR #24 merged; no open PR | **Keep pending review** — local `site-dedup` worktree is dirty with an untracked status document; do not remove the remote until the worktree is reviewed. |

`origin/HEAD` points to `origin/main` and is not a separate branch for cleanup. The requested `dependabot/*` search found this one remote Dependabot branch; PR #8 (“Bump requests from 2.32.5 to 2.34.2”) is **MERGED**, not open. Other historical Dependabot PRs #5–#7 are also merged, with no corresponding remote branches in the current remote branch list.

## Pane inventory and stale candidates

Read from `runpane panes list --json`. Repo-matching panes identify as repo `Internship Watcher` (repoId 3); the inventory also contains panes for unrelated repositories, omitted here.

| Pane | Worktree / branch | State and last activity | Staleness assessment | Recommendation |
|---|---|---|---|---|
| `sai` (`b1339cb0…`) | `worktrees/sai-1` / `site-dedup` | Stopped, idle; last activity 2026-12-01; auto-paused 2026-12-04 | **Looks stale**, but its worktree has an untracked status document | **Keep pending review**; after inspecting/saving that file, consider archiving the Pane. |
| `vansh-dedup` (`373d7028…`) | `worktrees/vansh-dedup` | Stopped, idle; last activity 2026-12-01; pinned | Old/stopped, but requested WIP | **Keep** per explicit instruction. |
| `feed-close` (`851327a7…`) | `worktrees/feed-close` | Stopped, idle; last activity 2026-12-01; pinned | Old/stopped, but requested WIP | **Keep** per explicit instruction. |
| `laptop-alert` (`80bcc5da…`) | `worktrees/laptop-alert` | Stopped, idle; last activity 2026-12-01; pinned | Old/stopped, but requested WIP | **Keep** per explicit instruction. |
| `workday-pages` (`536ad60f…`) | `worktrees/workday-pages` | Stopped, idle; last activity 2026-12-01; pinned | Old/stopped, but requested WIP | **Keep** per explicit instruction. |
| `main-1` (`228d780c…`) | `worktrees/main-1-1` / `main-1-1` | Running, active; last activity 2026-12-14 | Current audit Pane | **Keep** while this session/report is active. |
| `frontend-sai` (`9187f879…`) | `worktrees/frontend-sai` | Running, agent blocked; last activity 2026-12-14; pinned | **Not stale**; current-day activity and explicitly requested branch | **Keep**. |
| `pr29-fixes` (`588e61c9…`) | `worktrees/pr29-fixes` | Running, agent blocked; last activity 2026-12-14; pinned | **Not stale**; current-day activity and appears related to open PR #29 | **Keep** pending its active work. Its worktree was not in `git worktree list`, so no branch/dirty-state mapping was available. |

No Pane listed for the reserve branch or detached `main-site` scratch worktree. `runpane panes list` reported state without making changes.

## Approval-gated cleanup proposals

After Sai and the orchestrator review this report, candidates for deletion are `_reserve/b4932458`, `origin/cleanup-workday-handoff`, `origin/dependabot/pip/requests-2.34.2`, `origin/handoff-2026-11-29`, and `origin/pinger-multi-repo`. Candidates for Pane archiving are limited to the stale `sai` Pane after the dirty worktree file is handled. Keep `avy-dev`, both dirty `site-dedup` worktrees, and the `main-site` scratch worktree pending inspection. Preserve `main`, `sai`, `frontend-sai`, `frontend-redesign`, and the four requested WIP branches and their panes. These are recommendations only; no cleanup action was taken.
