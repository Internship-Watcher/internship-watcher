import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "check_planning_paths.py"


def run(paths):
    return subprocess.run(
        [sys.executable, str(SCRIPT)],
        input="\n".join(paths) + "\n",
        capture_output=True,
        text=True,
    )


class PlanningGuardTest(unittest.TestCase):
    def assertBlocked(self, path):
        result = run([path])
        self.assertEqual(result.returncode, 1, f"{path} should be blocked")
        self.assertIn(path, result.stdout)

    def assertAllowed(self, path):
        result = run([path])
        self.assertEqual(result.returncode, 0, f"{path} should be allowed: {result.stdout}")

    def test_blocks_planning_doc_folders(self):
        for path in ["sai_docs/00-TODO.md", "avy_docs/plan.md", "x_docs/a/b.md"]:
            self.assertBlocked(path)

    def test_blocks_personal_agent_and_editor_files(self):
        for path in [
            "AGENTS.md",
            "site/AGENTS.md",
            "AGENTS.override.md",
            ".vscode/settings.json",
            ".idea/workspace.xml",
            ".cursor/rules.md",
            ".claude/settings.local.json",
            "notes.local.md",
            ".DS_Store",
            "site/.DS_Store",
        ]:
            self.assertBlocked(path)

    def test_blocks_icloud_duplicate_files(self):
        for path in ["pipeline 2.py", "site/app/page 3.tsx", "README 2.md", "tests 2/x.py"]:
            self.assertBlocked(path)

    def test_allows_production_files(self):
        for path in [
            "CLAUDE.md",
            "HANDOFF.md",
            "README.md",
            "docs/architecture.md",
            "pipeline.py",
            "site/public/companies/amazon.com.png",
            "web_docs_helper.py",
            "nested/sai_docs/file.md",
            "step 2 notes.py",
            ".github/workflows/test.yml",
        ]:
            self.assertAllowed(path)

    def test_reports_every_blocked_path_and_passes_empty_input(self):
        result = run(["pipeline.py", "sai_docs/a.md", "AGENTS.md"])
        self.assertEqual(result.returncode, 1)
        self.assertIn("sai_docs/a.md", result.stdout)
        self.assertIn("AGENTS.md", result.stdout)
        self.assertNotIn("pipeline.py", result.stdout)
        self.assertEqual(run([]).returncode, 0)


if __name__ == "__main__":
    unittest.main()
