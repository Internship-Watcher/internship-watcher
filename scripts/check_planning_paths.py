#!/usr/bin/env python3
"""Reject paths that must never land in the shared `dev` or production `main`.

Reads one repository path per line on stdin (for example from
`git diff --name-only --diff-filter=ACMRT BASE...HEAD`), prints each blocked
path with the reason, and exits 1 if any were found.

Blocked:
- planning docs: any top-level `*_docs/` folder (sai_docs/, avy_docs/, ...),
  which live only on each developer's own branch (sai-dev, avy-dev);
- personal agent and editor files: AGENTS.md / AGENTS.override.md (generated
  by local agent tools), .vscode/, .idea/, .cursor/, .claude/, *.local.md,
  .DS_Store;
- iCloud duplicate copies such as `pipeline 2.py` or a `tests 2/` folder.
"""

import re
import sys

PERSONAL_DIRS = {".vscode", ".idea", ".cursor", ".claude"}
PERSONAL_FILES = {"AGENTS.md", "AGENTS.override.md", ".DS_Store"}
ICLOUD_DUPLICATE = re.compile(r" \d+(\.[^./ ]+)?$")


def reason(path):
    parts = path.split("/")
    if len(parts) > 1 and parts[0].endswith("_docs"):
        return "planning docs belong on your own dev branch (sai-dev / avy-dev)"
    if any(part in PERSONAL_DIRS for part in parts[:-1]):
        return "personal editor/agent settings"
    name = parts[-1]
    if name in PERSONAL_FILES or name.endswith(".local.md"):
        return "personal agent/editor file"
    if any(ICLOUD_DUPLICATE.search(part) for part in parts):
        return "looks like an iCloud duplicate copy"
    return None


def main():
    blocked = []
    for line in sys.stdin:
        path = line.strip()
        if path and (why := reason(path)):
            blocked.append((path, why))
    for path, why in blocked:
        print(f"{path}: {why}")
    return 1 if blocked else 0


if __name__ == "__main__":
    sys.exit(main())
