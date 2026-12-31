"""Run only against a disposable TEST_DATABASE_URL (the public schema is reset)."""
from contextlib import contextmanager
import os
from pathlib import Path
from threading import Thread
import time
import unittest

import psycopg
from psycopg import sql

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parents[1]
A = "00000000-0000-0000-0000-00000000000a"
B = "00000000-0000-0000-0000-00000000000b"
HIDE = """insert into public.recommendation_dismissals (user_id, identity)
          select auth.uid(), 'role-' || n from generate_series(%s::int, %s::int) n on conflict do nothing"""
TRACK = """insert into public.user_jobs (user_id, job_id, status)
           select auth.uid(), 'greenhouse:acme:' || n, 'saved' from generate_series(%s::int, %s::int) n"""


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class AccountLimitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            for role in ("anon", "authenticated", "service_role"):
                conn.execute(f"drop role if exists {role}")
            conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
            for path in sorted((ROOT / "supabase/migrations").glob("*.sql")):
                with conn.transaction():
                    conn.execute(path.read_bytes())
            conn.execute("""insert into public.jobs (id, identity, source, company, title, url)
                select 'greenhouse:acme:' || n, 'acme-' || n, 'greenhouse', 'Acme', 'Intern ' || n,
                       'https://example.test/' || n from generate_series(1, 3100) n""")

    def setUp(self):
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("delete from auth.users")
            conn.execute("insert into auth.users (id) values (%s), (%s)", (A, B))

    @contextmanager
    def signed_in(self, user):
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (user,))
            conn.execute("set role authenticated")
            conn.commit()
            yield conn

    def scalar(self, conn, query, params=()):
        row = conn.execute(query, params).fetchone()
        assert row
        return row[0]

    def count(self, table, user=A):
        query = sql.SQL("select count(*) from {} where user_id = %s").format(sql.Identifier("public", table))
        with psycopg.connect(TEST_URL) as conn:
            return self.scalar(conn, query, (user,))

    def refused(self, conn, statement, params=()):
        with self.assertRaises(psycopg.errors.ProgramLimitExceeded):
            conn.execute(statement, params)
        conn.rollback()

    def test_hidden_roles_stop_at_the_limit_and_undo_makes_room(self):
        with self.signed_in(A) as conn:
            self.refused(conn, HIDE, (1, 5001))
            conn.execute(HIDE, (1, 5000))
            conn.commit()
            self.refused(conn, HIDE, (5001, 5001))
            # Hiding a role that is already hidden still succeeds at the limit.
            conn.execute(HIDE, (1, 1))
            conn.execute("delete from public.recommendation_dismissals where identity = 'role-1'")
            conn.execute(HIDE, (5001, 5001))
            conn.commit()
        with self.signed_in(B) as conn:
            conn.execute(HIDE, (1, 1))
            conn.commit()
        self.assertEqual((self.count("recommendation_dismissals"), self.count("recommendation_dismissals", B)), (5000, 1))

    def test_long_hidden_role_keys_are_refused(self):
        with self.signed_in(A) as conn:
            insert = "insert into public.recommendation_dismissals values (auth.uid(), %s)"
            conn.execute(insert, ("x" * 600,))
            with self.assertRaises(psycopg.errors.CheckViolation):
                conn.execute(insert, ("y" * 601,))

    def parallel(self, statement, first, second):
        """Hold the first change open while a second connection tries the next one."""
        errors = []

        def late():
            try:
                with self.signed_in(A) as conn:
                    conn.execute(statement, second)
                    conn.commit()
            except psycopg.Error as exc:
                errors.append(type(exc))

        with self.signed_in(A) as conn:
            conn.execute(statement, first)
            thread = Thread(target=late)
            thread.start()
            time.sleep(0.4)
            waited = thread.is_alive()
            conn.commit()
        thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertTrue(waited)
        self.assertEqual(errors, [psycopg.errors.ProgramLimitExceeded])

    def test_parallel_requests_cannot_pass_the_limits(self):
        self.parallel(HIDE, (1, 3000), (3001, 5001))
        self.assertEqual(self.count("recommendation_dismissals"), 3000)
        self.parallel(TRACK, (1, 2000), (2001, 3001))
        self.assertEqual(self.count("user_jobs"), 2000)

    def test_tracked_jobs_stop_at_the_limit_and_can_still_be_edited(self):
        with self.signed_in(A) as conn:
            self.refused(conn, TRACK, (1, 3001))
            conn.execute(TRACK, (1, 3000))
            conn.commit()
            with self.assertRaises(psycopg.errors.ProgramLimitExceeded):
                conn.execute("select public.save_job('greenhouse:acme:3001', 'saved')")
            conn.rollback()
            conn.execute("update public.user_jobs set status = 'applied', notes = 'Sent' where job_id = 'greenhouse:acme:1'")
            conn.execute("delete from public.user_jobs where job_id = 'greenhouse:acme:2'")
            conn.execute("select public.save_job('greenhouse:acme:3001', 'saved')")
            conn.commit()
        self.assertEqual(self.count("user_jobs"), 3000)

    def test_history_keeps_the_newest_changes(self):
        with self.signed_in(A) as conn:
            conn.execute(TRACK, (1, 3000))
            for status in ("applied", "interviewing", "offer"):
                conn.execute("update public.user_jobs set status = %s", (status,))
            conn.commit()
            history = conn.execute("""select status::text, count(*) from public.user_job_events
                                      group by status order by 2, 1""").fetchall()
        self.assertEqual(history, [("saved", 1000), ("applied", 3000), ("interviewing", 3000), ("offer", 3000)])
        with self.signed_in(B) as conn:
            conn.execute(TRACK, (1, 1))
            conn.commit()
        self.assertEqual(self.count("user_job_events", B), 1)

    def test_notes_have_a_total_limit(self):
        with self.signed_in(A) as conn:
            conn.execute(TRACK, (1, 1001))
            conn.commit()
            self.refused(conn, "update public.user_jobs set notes = repeat('n', 5000)")
            conn.execute("update public.user_jobs set notes = repeat('n', 5000) where job_id <> 'greenhouse:acme:1'")
            conn.commit()
            self.refused(conn, "update public.user_jobs set notes = 'one more' where job_id = 'greenhouse:acme:1'")
            conn.execute("update public.user_jobs set status = 'applied' where job_id = 'greenhouse:acme:1'")
            conn.execute("update public.user_jobs set notes = 'Shorter' where job_id = 'greenhouse:acme:2'")
            conn.execute("update public.user_jobs set notes = 'one more' where job_id = 'greenhouse:acme:1'")

    def test_display_names_are_short_and_a_long_sign_up_name_is_cut(self):
        with self.signed_in(A) as conn:
            conn.execute("update public.profiles set display_name = repeat('é', 200)")
            with self.assertRaises(psycopg.errors.CheckViolation):
                conn.execute("update public.profiles set display_name = repeat('n', 201)")
        with psycopg.connect(TEST_URL) as conn:
            conn.execute("""insert into auth.users (id, raw_user_meta_data) values
                ('00000000-0000-0000-0000-00000000000c', jsonb_build_object('full_name', repeat('n', 5000)))""")
            self.assertEqual(self.scalar(conn, """select length(display_name) from public.profiles
                where user_id = '00000000-0000-0000-0000-00000000000c'"""), 200)

    def test_a_single_edit_stays_fast_at_the_limits(self):
        with self.signed_in(A) as conn:
            conn.execute(TRACK, (1, 3000))
            conn.execute("update public.user_jobs set status = 'applied'")
            conn.execute("update public.user_jobs set status = 'offer'")
            conn.execute(HIDE, (1, 4999))
            conn.commit()
            started = time.monotonic()
            conn.execute("update public.user_jobs set status = 'rejected' where job_id = 'greenhouse:acme:1'")
            conn.execute(HIDE, (5000, 5000))
            conn.commit()
            self.assertLess(time.monotonic() - started, 0.5)


if __name__ == "__main__":
    unittest.main()
