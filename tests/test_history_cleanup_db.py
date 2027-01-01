"""Run only against a disposable TEST_DATABASE_URL (the public schema is reset)."""
import os
from pathlib import Path
import unittest

import psycopg

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parents[1]
MIGRATION = "20270101001500_tracker_history.sql"
A = "00000000-0000-0000-0000-00000000000a"
B = "00000000-0000-0000-0000-00000000000b"
JOB = "greenhouse:acme:1"


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class HistoryCleanupTests(unittest.TestCase):
    def setUp(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            for role in ("anon", "authenticated", "service_role"):
                conn.execute(f"drop role if exists {role}")
            conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
            for path in sorted((ROOT / "supabase/migrations").glob("*.sql")):
                if path.name < MIGRATION:
                    with conn.transaction():
                        conn.execute(path.read_bytes())
            conn.execute("insert into auth.users (id) values (%s), (%s)", (A, B))
            conn.execute("""insert into public.jobs (id, identity, source, company, title, url)
                select 'greenhouse:acme:' || n, 'acme-' || n, 'greenhouse', 'Acme', 'Intern ' || n,
                       'https://example.test/' || n from generate_series(1, 2) n""")

    def apply(self):
        path = ROOT / "supabase/migrations" / MIGRATION
        if path.exists():
            with psycopg.connect(TEST_URL) as conn:
                conn.execute(path.read_bytes())

    def as_user(self, user, *statements):
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (user,))
            conn.execute("set role authenticated")
            for statement in statements:
                conn.execute(statement)

    def history(self, user=A):
        with psycopg.connect(TEST_URL) as conn:
            return conn.execute("select job_id, status::text from public.user_job_events where user_id = %s order by id",
                                (user,)).fetchall()

    SAVE = f"insert into public.user_jobs (user_id, job_id, status) values (auth.uid(), '{JOB}', 'saved')"
    UNSAVE = f"delete from public.user_jobs where user_id = auth.uid() and job_id = '{JOB}'"

    def test_unsaving_a_job_removes_its_history(self):
        self.apply()
        for user in (A, B):
            self.as_user(user, self.SAVE)
        self.as_user(A, self.UNSAVE)
        self.assertEqual(self.history(), [])
        self.assertEqual(self.history(B), [(JOB, "saved")], "another account's history stays")
        self.as_user(A, self.SAVE)
        self.assertEqual(self.history(), [(JOB, "saved")], "saving again starts a new history")

    def test_history_left_by_earlier_unsaves_is_cleaned_up_once(self):
        self.as_user(A, self.SAVE, self.UNSAVE, self.SAVE.replace(JOB, "greenhouse:acme:2"))
        self.apply()
        self.assertEqual(self.history(), [("greenhouse:acme:2", "saved")])

    def test_the_full_job_list_may_take_longer_than_the_default_limit(self):
        self.apply()
        with psycopg.connect(TEST_URL) as conn:
            row = conn.execute("""select proconfig from pg_catalog.pg_proc
                where oid = 'public.read_feed_changes(bigint)'::regprocedure""").fetchone()
        assert row
        self.assertIn("statement_timeout=10s", row[0])

    def test_deleting_an_account_still_works(self):
        self.apply()
        self.as_user(A, self.SAVE)
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("delete from auth.users where id = %s", (A,))
        self.assertEqual(self.history(), [])


if __name__ == "__main__":
    unittest.main()
