# intrn engineering orchestration — Avy's branch only

Keep this playbook in `avy_docs/` on `avy-dev`, never in a promotion PR. Read it before staffing a task. Prioritize quality and time to notify users, then conserve compute. Pane MCP is the primary coordinator; Agent Deck is fallback only. Don't run two coordinators on the same work.

This is the default development plan, not a permanent ranking. For a fresh feature checkout without these notes, read `git show origin/avy-dev:avy_docs/orchestration.md` from the coordinator. Give workers only the context their task needs.

## Who owns what

- **Codex:** product ideas, architecture, prioritization, acceptance criteria, sensitive decisions, final review and integration. Do trivial fixes directly; delegate routine execution. The owner controls approvals, production changes, deployment and spending.
- **Claude Opus:** senior engineer for a complex feature. Own local design, divide the work, resolve blockers, review the combined diff and send one concise report. May delegate bounded subtasks, not product decisions.
- **Grok via Cursor:** use regularly. Pin `grok-4.7-medium` for routine engineering, tests and investigation; `grok-4.7-high` for substantial implementation, debugging or independent review. Prefer standard speed. No Auto or Composer unless Avy opts in after evaluation.
- **Claude Sonnet:** own substantial, well-specified features across React/Next.js, TypeScript, Python, APIs and Supabase integrations. Work from an approved design.
- **Claude Haiku:** map dependencies, triage CI failures, extract requirements, draft docs and scaffold fixtures or tests. Claude models and native subagents draw on shared limits.
- **Gemini via Antigravity (`agy`) only:** hands-on engineering, focused fixes, debugging, browser UX checks, data analysis, external research and independent review. Use the strongest included Gemini reasoning model available. In Pane, use `agents_start` with `toolCommand` set to `agy --model gemini-4-hydrogen-xhigh` (Gemini 4 Hydrogen XHigh). Verify the selected model. Do not use standalone `gemini`, metered API keys or silent downgrades.

## Starting allocation and review

For the first few batches, try Gemini XHigh 25%, Grok High 20%, Grok Medium 15%, Opus 12%, Sonnet 12%, Haiku 6% and Codex 10% of engineering work. These are rough starting weights, not token budgets, performance claims or quotas to fill. Route by fit, live limits and observed results. Do not add agents just to meet a percentage. Composer stays off, including for experiments unless Avy approves.

| Task | Implementation | Verification |
| --- | --- | --- |
| Architecture, data integrity, auth, notification timing | Codex sets constraints; Opus designs or implements | Independent review, relevant integration tests and Codex sign-off |
| Performance or difficult bug | Opus or Gemini; Grok builds the reproduction or benchmark | Compare baseline and candidate under identical conditions; separate time to publish from total runtime |
| UI and APIs | Sonnet, Gemini or Grok High | Another model checks acceptance criteria; browser checks for visible changes |
| Routine tests, docs or triage | Haiku or Grok Medium | Deterministic checks first; escalate ambiguous findings |

## Before staffing

Check live usage before a substantial batch, at handoff or after a limit. Don't require screenshots when the CLI works. Use fresh, isolated terminals for interactive commands, not an active worker's input.

| Provider | Read-only check | What matters |
| --- | --- | --- |
| Codex | `/status` or `codex app-server` → initialize then `account/rateLimits/read` | Primary and secondary `usedPercent`, window length and `resetsAt` |
| Claude Code | `/usage` | Session, week and any model caps; check eligibility before assigning Opus |
| Cursor | `cursor-agent` → `/usage`; `cursor-agent --list-models` | Included pool, reset date, on-demand spending; a listed model alone doesn't prove access |
| Gemini via Antigravity | `agy models` and `agy usage` | Recheck the highest available reasoning tier, five-hour and weekly limits. If unavailable, reroute or ask rather than using paid fallback. |

Use remaining headroom and time to reset, not fixed percentages. Reserve Codex for decisions and review. Shift routine implementation toward Grok when Claude is tight; use Haiku/Sonnet when Cursor is tight. Never enable overages or assume an unbounded spend limit is free. If included access is uncertain, pause that provider. Keep credentials, account output and transient quotas out of Git.

## Pane workflow

1. Check open PRs, existing worktrees and `git status` for overlap. Start isolated feature work from current `origin/dev`, not `avy-dev`. Keep one writer per worktree: tabs in the same Pane share files. Assign non-overlapping files and define tests, boundaries and stop conditions.
2. Small task: Codex directly assigns one worker. Large task: Codex → Opus → workers, no further delegation. Start with one lead and up to two parallel workers. Avoid idle agents and duplicate edits. Use `agents_ask` for a short read-only opinion and `agents_start` for work. Verify the selected model. Pane → Cursor → Grok Medium read-only was tested; verify nested Opus → Grok handoff in a disposable worktree before relying on it. Until then, Codex dispatches Opus's subtasks.
3. During active work, use `runpane report --state done --summary '…'` or `blocked`/`failed`, watch for `agent.report`, check `agents_status` on blockers and use `agents_send` for follow-ups. Don't resend delivered messages. Don't assume reports wake a finished chat or enable unattended loops without authorization.
4. Return a short report: outcome, files, tests and skips, benchmark if relevant, remaining issues and commit if any. Prefer a different model for consequential reviews. Codex verifies the actual diff, checks for overlapping PRs again, runs project checks per `CLAUDE.md`, and reports to Avy. No worker production access, merging, pushing, secret changes or deletion without explicit scope.

## Learn from actual development

At each substantial handoff, capture a short observation here when a routing choice helped or hurt. Review after three comparable tasks or immediately after a serious failure. Use CI, Git and benchmark scripts for measurements; do not ask a model to estimate missing numbers.

- Compare correctness, defects caught or missed, elapsed time, rework, unrelated changes and relative usage when measurable. Include time spent coordinating and reviewing, not just worker time.
- If outcomes are unclear, compare the same historical task in isolated worktrees with the same starting commit, acceptance tests and scope. Rotate reviewers. No production writes or paid fallbacks.
- Change one routing rule at a time, record the evidence and check the next comparable task. Keep this log on `avy-dev` only. No raw transcripts, account details or sensitive data.

**Observation template:** Date / task or PR · model and effort · outcome and evidence · what slowed us down or helped · adjustment to try · when to revisit.

**First validation:** Verify Pane → Antigravity XHigh and Opus → Grok → Opus reporting on small isolated tasks. A successful model listing is not a successful handoff.
