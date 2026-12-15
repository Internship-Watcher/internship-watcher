# intrn engineering orchestration — Avy's branch only

Keep this playbook in `avy_docs/` on `avy-dev`, never in a promotion PR. Read it before staffing a task. Prioritize quality and time to notify users, then conserve compute. Pane MCP is the primary coordinator; Agent Deck is fallback only. Don't run two coordinators on the same work.

## Who owns what

- **Codex:** product ideas, architecture, prioritization, acceptance criteria, sensitive decisions, final review and integration. Do trivial fixes directly; delegate routine execution. The owner controls approvals, production changes, deployment and spending.
- **Claude Opus:** senior engineer for a complex feature. Own local design, divide the work, resolve blockers, review the combined diff and send one concise report. May delegate bounded subtasks, not product decisions.
- **Grok via Cursor:** use regularly. Pin `grok-4.7-medium` for routine engineering, tests and investigation; `grok-4.7-high` for substantial implementation, debugging or independent review. Prefer standard speed. No Auto or Composer unless Avy opts in after evaluation.
- **Claude Haiku:** scoped searches, triage, documentation and test scaffolding. Sonnet is an option for larger well-specified implementation. Claude models and native subagents draw on shared limits.
- **Gemini via Antigravity (`agy`) only:** research, deep analysis and independent review. Use the strongest included Gemini reasoning model available. In Pane, use `agents_start` with `toolCommand` set to `agy --model gemini-4-hydrogen-xhigh` (Gemini 4 Hydrogen XHigh). Verify the selected model. Do not use standalone `gemini`, metered API keys or silent downgrades.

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
