# Using Freehand as a worker harness

Added Dec 14, 2026. Source: <https://github.com/microsoft/FreeHand> (MIT, alpha, read at commit `a5e3ebe`, Dec 13).

## What it is

Freehand is Microsoft Research's agent harness: a ~200-word system prompt, one `bash` tool, and a model that manages its own context. In their paper it beat Codex and Claude Code on score and cost **with frontier models** (GPT-6-astra, Claude Opus 5.5, Gemini 4 Carbon). With weaker models (GPT-6 Sol, Sonnet 5.5) the first-party harness wins.

**Two things to know before using it:**
- **No sandbox and no approval prompts.** Every command runs as you, with your env vars (API keys, `DATABASE_URL`) passed through. Our only guardrails are the worktree, the hook and the env policy below.
- **Claude subscriptions don't work.** Claude models need an Anthropic API key. A ChatGPT Plus/Pro login works, so Freehand uses the same OpenAI quota as Codex.

## How it fits our setup

The orchestration stays the same: Opus (Claude Code) is the brain and reviewer, and cheap workers run in parallel, one Pane per feature.

| Task | Worker |
|---|---|
| Hard, self-contained coding (a test-first fix, a refactor, a real-data investigation) | **Freehand + GPT-6-astra** (new) |
| Routine or menial edits | Codex `gpt-6-luna` / `gpt-6.1-terra`, Haiku |
| Review, merges, pushes, PRs, anything touching production | Opus brain only |

Don't run Freehand with luna/Sol-tier models; the paper shows it does worse there than Codex.

## One-time setup

```bash
# 1. Install (uv is already at /opt/homebrew/bin/uv)
uv tool install --python 3.12 freehand-ai     # or: pip install freehand-ai
freehand --version

# 2. Sign in with your ChatGPT plan (same quota as Codex); browser opens
freehand login
freehand check                                # a few tiny live requests to confirm

# 3. Let Freehand talk to Pane (notify, report blocked, browser tools)
freehand mcp add pane -- npx --yes runpane@latest mcp
freehand mcp tools pane | head

# 4. Sanity-check
freehand doctor
```

### 5. Guardrails in `~/.freehand/config.json`

Merge these keys into the file `freehand login` created (it must stay valid JSON):

```json
{
  "shell_environment_policy": { "ignore_default_excludes": false },
  "notify": "system",
  "hooks": {
    "pre_bash": [{ "command": "~/.freehand/guard.sh", "timeout_s": 10 }]
  }
}
```

- `shell_environment_policy` drops every `*KEY*`, `*SECRET*` and `*TOKEN*` variable from the model's commands. `DATABASE_URL` and `WORKDAY_DATABASE_URL` don't match those patterns, so **never start Freehand in a shell that exports them**.
- The hook gets a JSON event on stdin (`{"session", "cwd", "command"}`). A non-zero exit blocks the command and the model sees the hook's message (checked in `src/freehand/hooks.py`).

`~/.freehand/guard.sh` (`chmod +x`). It blocks the actions that are reserved for the brain or need your OK:

```bash
#!/bin/sh
# Freehand pre_bash hook: refuse pushes, merges, PR/issue writes and prod DB access.
cmd=$(cat)   # the whole JSON event; substring matching on it is enough here
case "$cmd" in
  *"git push"*|*"gh pr create"*|*"gh pr merge"*|*"gh pr comment"*|*"gh pr review"*|*"gh issue"*|\
  *"gh api"*"-X"*|*"psql"*|*"supabase db push"*|*"wrangler deploy"*|*"git stash pop"*|*"git stash drop"*)
    echo "blocked by guard.sh: ask the orchestrator" >&2; exit 1;;
esac
exit 0
```

Test it: `echo '{"command":"git push origin sai"}' | ~/.freehand/guard.sh; echo $?` should print the message and `1`.

### 6. Project instructions: the AGENTS.md gotcha

Freehand loads `AGENTS.md` and falls back to `CLAUDE.md` **only where a directory has no `AGENTS.md`**. The main checkout has an untracked `AGENTS.md` that Pane wrote (Pane context only), so a Freehand session there would **never see our `CLAUDE.md` rules**. The fix is a personal `~/.freehand/AGENTS.md`, which every session loads:

```markdown
- At the start of every task, read the repository's CLAUDE.md (and any CLAUDE.md in the current directory) and follow it, even when an AGENTS.md exists.
- Write a failing test that reproduces a bug before fixing it.
- Never push, open or merge PRs, post on GitHub, or write to a production database. Commit locally and report back.
- In a Pane Session as a worker, report blocked with `runpane report --state blocked --question "..."` instead of asking in the terminal.
- Put scratch files in $PANE_SCRATCH_DIR.
```

The first time Freehand starts in a folder, it asks whether you trust it. Answer **trust** for this repo and its worktrees, or nothing from `AGENTS.md`/`CLAUDE.md` is loaded.

## Daily use

**From a Pane (the usual path).** Pane has no built-in Freehand agent, so use a custom command:

```bash
runpane agents start --pane <pane-id> --tool-command "freehand" \
  --prompt "<task brief>" --yes --json
```

Or from the brain, `agents_start` with `pane` and the same `tool_command`. The tab is a normal interactive Freehand session, so `agents_send` / `panels_input` reach it like any other agent.

**Headless (scripts, quick one-offs):**

```bash
cd worktrees/<feature>
freehand -p "task" --json > $PANE_SCRATCH_DIR/fh.jsonl   # summary on stdout, activity on stderr
freehand -c -p "now run the full test suite"             # next message in the same session
```

**In a session:** `/model` picks the model (pick GPT-6-astra), `/diff` shows what changed, `/undo` rolls back a turn (not a backup: ignored files and `node_modules` aren't covered), `/review` reviews uncommitted changes, `/export` saves the transcript as HTML.

**Brain checklist for each Freehand worker:**
1. Give it its own Pane/worktree on the right branch (`sai`-based for backend, `frontend-sai` for site work).
2. The brief names the failing test to write first and the test commands: `python3 -m unittest discover -s tests -v`, `node --test internship-pinger/worker.test.js`, and `npm test` in `site/` (Node 22.18+).
3. When it reports done, review `git diff` in its worktree before anything is merged or pushed.
4. `freehand stats` compares token use with Codex and Claude Code. Check it after a few days to decide whether it's worth keeping.

## Tomorrow (Dec 15): where Freehand fits the brief

From [`archive/10-morning-brief-2026-12-15.md`](archive/10-morning-brief-2026-12-15.md):

| Brief item | Who |
|---|---|
| A1 watch-search pagination fix (test first: 150 matches over two checks, each surfaced once) | **Freehand + GPT-6-astra** in the `frontend-sai` Pane |
| A2 small site fixes (banner compare, Node pin, tracker `postingUrl()`) | Codex luna in a second tab of the same Pane |
| A5 `posting_snapshot` read-only test in `rls_test.sql` | Codex terra (no local Postgres; GitHub's `db` check runs it) |
| Merge `pr29-fixes`, run all suites, review, push, PR into `frontend-redesign`, post the #29 review | Opus brain, after your OK |
| Part B items 1–4 | On hold until you say start. Item 2 (`workday-pages`) and item 4 (`vansh-dedup`) are good Freehand candidates. |

## Morning prep, in order

- [ ] **Freehand:** setup steps 1–6 above. Finish with `freehand check` and `freehand doctor`, and test the guard hook.
- [ ] **Node 22.18+:** `npm test` in `site/` fails on Node 22.15, which is what this Mac has, so A1 and A2 can't be verified without it. Run `brew upgrade node@22` (or `nvm install 22`), then `node -v`.
- [ ] **Pane reachable from the workers:** `codex mcp list` and `freehand mcp tools pane` both show `pane`.
- [ ] **Brain session:** `claude` in the main checkout (`sai` branch). Optional: `claude --advisor fable` lets the brain consult Fable on hard calls, but it uses Claude quota. Don't use `/advisor`, which saves the setting for every session.
- [ ] Say: *"resume from sai_docs/archive/10-morning-brief-2026-12-15.md, use Freehand for A1"*.
- [ ] Answer the four decisions at the bottom of the brief.

Nothing else from Claude Code or Codex needs setting up. Codex 0.172 already has hooks and approval checks on. Leave `multi_agent_v2` off: Pane runs the parallel workers. Claude Code's background sessions and per-subagent worktrees exist, but Pane already covers them.
