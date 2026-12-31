"""Removing SmartRecruiters must not hide jobs that other lists still have."""
import json
import os
import unittest
from datetime import datetime, timezone
from pathlib import Path

import psycopg

ROOT = Path(__file__).parents[1]
MIGRATION = ROOT / "supabase/migrations/20270101001400_drop_smartrecruiters.sql"
TEST_URL = os.environ.get("TEST_DATABASE_URL")
USER = "00000000-0000-0000-0000-00000000d0d0"


class ConfigTests(unittest.TestCase):
    def test_no_smartrecruiters_boards_are_read(self):
        companies = json.loads((ROOT / "config.json").read_text())["companies"]
        self.assertEqual([c["name"] for c in companies if c["ats"] == "smartrecruiters"], [])


@unittest.skipUnless(TEST_URL, "TEST_DATABASE_URL is not set")
class DropSmartRecruitersTests(unittest.TestCase):
    def test_removes_open_untracked_listings_and_keeps_other_copies(self):
        assert TEST_URL
        now = datetime.now(timezone.utc)
        with psycopg.connect(TEST_URL) as conn:
            def job(job_id, source, identity, closed=None):
                conn.execute("""insert into public.jobs (id, identity, company, title, location, url, source, first_seen,
                                                         last_seen, closed_at)
                                values (%s, %s, 'Acme', %s, '', 'https://example.test/x', %s, %s, %s, %s)""",
                             (job_id, identity, identity, source, now, now, closed))
            job("smartrecruiters:t:1", "smartrecruiters", "sr-only")
            job("smartrecruiters:t:2", "smartrecruiters", "sr-shared")
            job("simplify:t2", "simplify", "sr-shared")
            job("smartrecruiters:t:3", "smartrecruiters", "sr-tracked")
            job("smartrecruiters:t:4", "smartrecruiters", "sr-closed", now)
            job("greenhouse:t:5", "greenhouse", "sr-other")
            conn.execute("insert into auth.users (id, email) values (%s, 'sr@example.test')", (USER,))
            conn.execute("""insert into public.user_jobs (user_id, job_id, status)
                            values (%s, 'smartrecruiters:t:3', 'saved')""", (USER,))
            conn.execute(MIGRATION.read_bytes())
            left = {row[0] for row in conn.execute("select id from public.jobs where identity like 'sr-%'")}
            shown = {row[0] for row in conn.execute("select id from public.feed_jobs where identity like 'sr-%'")}
            conn.rollback()
        self.assertEqual(left, {"simplify:t2", "smartrecruiters:t:3", "smartrecruiters:t:4", "greenhouse:t:5"})
        self.assertIn("simplify:t2", shown)
        self.assertNotIn("smartrecruiters:t:1", shown)


if __name__ == "__main__":
    unittest.main()
