"""Run only against a disposable TEST_DATABASE_URL (the public schema is reset)."""
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import psycopg

import cleanup
import db

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2027, 1, 15, 12, tzinfo=timezone.utc)
OLD = NOW - timedelta(days=31)
USER = "00000000-0000-0000-0000-000000000001"


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class CleanupDatabaseTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"DATABASE_URL": TEST_URL})
        env.start()
        self.addCleanup(env.stop)
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade")
            conn.execute("create schema public")
            conn.execute("drop schema if exists auth cascade")
            for role in ("anon", "authenticated", "service_role"):
                conn.execute(f"drop role if exists {role}")
            conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
            for path in sorted((ROOT / "supabase/migrations").glob("*.sql")):
                conn.execute(path.read_bytes())
            conn.execute("insert into auth.users (id) values (%s)", (USER,))

    def delete_batch(self, now, *, batch_size=cleanup.JOB_BATCH):
        with db.connect() as conn:
            return cleanup._delete(conn, now, batch_size, 750, jobs=True)

    def job(self, job_id, identity=None, *, title="Software Engineering Intern", company="Acme Inc.",
            terms=(), closed=None, url=None, seen=OLD, location="Remote"):
        with db.connect() as conn:
            conn.execute("""insert into public.jobs (id, identity, source, company, title, location, url,
                                                    terms, first_seen, last_seen, closed_at)
                            values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                         (job_id, identity or job_id, job_id.split(":")[0], company, title, location,
                          url or f"https://example.test/{job_id}", list(terms), seen, seen, closed))

    def remaining(self):
        with db.connect() as conn:
            return {row[0] for row in conn.execute("select id from public.jobs")}

    def test_closed_cutoff_and_reopen_after_preview(self):
        self.job("ashby:reopens", closed=OLD)
        self.job("ashby:cutoff", closed=NOW - timedelta(days=30))
        self.job("ashby:recent", closed=NOW - timedelta(days=29))
        self.assertEqual(cleanup.preview(NOW), 2)
        db.upsert_jobs([{"id": "ashby:reopens", "url": "https://example.test/reopened"}], NOW)
        self.assertEqual(self.delete_batch(NOW), 1)
        self.assertEqual(self.remaining(), {"ashby:reopens", "ashby:recent"})

    def test_open_jobs_are_never_deleted_whatever_their_season(self):
        self.job("ashby:open", title="Winter 2020 Intern", terms=["Winter 2020"], seen=NOW - timedelta(days=400))
        self.assertEqual(cleanup.preview(NOW), 0)
        self.assertEqual(self.delete_batch(NOW), 0)

    def test_job_references_and_saved_copies(self):
        for label in ("saved", "event", "notice", "old-hidden"):
            title = f"{label} Software Engineering Intern"
            self.job(f"ashby:{label}", label, closed=OLD, title=title)
            self.job(f"simplify:{label}", label, closed=OLD, title=title)
        self.job("ashby:unreferenced", closed=OLD)
        with db.connect() as conn:
            conn.execute("insert into public.user_jobs (user_id, job_id) values (%s,'ashby:saved')", (USER,))
            conn.execute("insert into public.user_job_events (user_id,job_id,status) values (%s,'ashby:event','saved')", (USER,))
            conn.execute("insert into public.notifications (user_id,job_id,channel) values (%s,'ashby:notice','email')", (USER,))
            conn.execute("insert into public.recommendation_dismissals values (%s,'old-hidden')", (USER,))
        self.assertEqual(cleanup.preview(NOW), 1)
        self.assertEqual(self.delete_batch(NOW), 1)
        self.assertEqual(len(self.remaining()), 8)

    def test_exact_and_fuzzy_closed_boards_keep_open_feed_copies_hidden(self):
        self.job("greenhouse:exact", "exact", closed=OLD)
        self.job("simplify:exact", "exact")
        self.job("smartrecruiters:fuzzy", company="Other Group", title="Engineering Intern / Software",
                 closed=OLD)
        self.job("vanshb03:fuzzy", company="OTHER Labs", title="Software: Engineering Internships Intern")
        self.job("ashby:closed-feed-copy", company="Other", title="Data Intern", closed=OLD)
        self.job("jobright:closed", company="Other Group", title="Internship Data", closed=OLD)
        self.job("simplify:fuzzy-other-company", company="Another Other", title="Data Intern")
        self.assertEqual(cleanup.preview(NOW), 2)
        self.assertEqual(self.delete_batch(NOW), 2)
        self.assertEqual(self.remaining(),
                         {"greenhouse:exact", "simplify:exact", "smartrecruiters:fuzzy",
                          "vanshb03:fuzzy", "simplify:fuzzy-other-company"})

    def test_closed_copy_stays_while_any_open_copy_could_reappear(self):
        # An older open board copy hidden by a newer closed one, and a spelling only the feed view joins.
        self.job("workday:acme:closed", "shared", closed=OLD)
        self.job("greenhouse:acme:open", "shared", seen=OLD - timedelta(days=5))
        self.job("greenhouse:beta:closed", company="Beta", title="Data Science Intern", closed=OLD)
        self.job("vanshb03:beta", company="Beta", title="DataScience Intern")
        self.job("greenhouse:delta:closed", company="Delta", title="Cplusplus Intern", closed=OLD)
        self.job("jobright:delta", company="Delta Inc.", title="C++ Internship")
        # Two closed copies of one job: only the first title matches the open one, but both dates count.
        self.job("workday:eps:first", "eps", company="Eps", closed=OLD - timedelta(days=39))
        self.job("workday:eps:second", "eps", company="Eps", title="SWE Intern", closed=OLD)
        self.job("jobright:eps", company="Eps")
        self.job("simplify:gone", company="Gamma", closed=OLD)
        self.assertEqual(cleanup.preview(NOW), 1)
        self.assertEqual(self.delete_batch(NOW), 1)
        self.assertNotIn("simplify:gone", self.remaining())

    def test_recently_closed_board_copy_protects_older_copy_of_its_identity(self):
        acme = {"company": "Acme", "location": "Seattle, WA"}
        self.job("simplify:old", "shared", title="SWE Intern", seen=NOW - timedelta(days=42),
                 closed=NOW - timedelta(days=32), **acme)
        self.job("greenhouse:acme:recent", "shared", title="Software Engineer Intern", seen=NOW - timedelta(days=5),
                 closed=NOW - timedelta(days=1), **acme)
        self.job("vanshb03:open", title="Software Engineer Intern", seen=NOW - timedelta(days=40),
                 url="https://go.vansh.nyc/acme", **acme)
        self.job("simplify:unrelated", company="Other", closed=OLD)

        self.assertEqual(cleanup.preview(NOW), 1)
        self.assertEqual(self.delete_batch(NOW), 1)
        self.assertEqual(self.remaining(), {"simplify:old", "greenhouse:acme:recent", "vanshb03:open"})
        db.refresh_feed_snapshot()
        with db.connect() as conn:
            self.assertIsNone(conn.execute(
                "select 1 from public.feed_jobs_snapshot where id = 'vanshb03:open'"
            ).fetchone())

    def test_visible_fuzzy_group_protects_saved_copy_after_it_closes(self):
        self.job("ashby:fuzzy", seen=datetime.now(timezone.utc) - timedelta(days=2))
        self.job("vanshb03:fuzzy", url="https://go.vansh.nyc/fuzzy",
                 seen=datetime.now(timezone.utc) - timedelta(days=2))
        now = datetime.now(timezone.utc)
        db.refresh_feed_snapshot()
        with db.connect() as conn:
            self.assertIsNotNone(conn.execute(
                "select 1 from public.feed_jobs_snapshot where member_identities @> %s",
                (["ashby:fuzzy", "vanshb03:fuzzy"],),
            ).fetchone())
            conn.execute("update public.jobs set closed_at = %s where id = 'vanshb03:fuzzy'", (now - timedelta(days=31),))
            conn.execute("insert into public.user_jobs (user_id, job_id) values (%s,'ashby:fuzzy')", (USER,))
        self.assertEqual(cleanup.preview(now), 0)
        self.assertEqual(self.delete_batch(now), 0)

    def test_daily_off_batches_page_view_cutoff_and_lock(self):
        for n in range(5):
            self.job(f"ashby:{n}", closed=OLD)
        cutoff = datetime(2025, 12, 15, 12, tzinfo=timezone.utc)
        with db.connect() as conn:
            for offset in (-2, -1, 0, 1):
                conn.execute("insert into public.page_views (at,path,visitor,session) values (%s,'/','v','s')",
                             (cutoff + timedelta(seconds=offset),))
        self.assertTrue(cleanup.run_daily(NOW, delete_jobs=False, batch_size=1))
        self.assertFalse(cleanup.run_daily(NOW, delete_jobs=True, batch_size=1))
        self.assertEqual(len(self.remaining()), 5)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select min(at), count(*) from public.page_views").fetchone(), (cutoff, 2))
            conn.execute("lock table public.recommendation_dismissals in row exclusive mode")
            self.assertIsNone(self.delete_batch(NOW, batch_size=1))
        self.assertEqual(self.delete_batch(NOW, batch_size=1), 1)
        self.assertEqual(len(self.remaining()), 4)

    def test_save_after_count_and_foreign_key_conflict(self):
        self.job("ashby:save-later", closed=OLD)
        self.job("ashby:blocked", closed=OLD)
        self.assertEqual(cleanup.preview(NOW), 2)
        with db.connect() as conn:
            conn.execute("insert into public.user_jobs (user_id, job_id) values (%s,'ashby:save-later')", (USER,))
            conn.execute("create table public.extra_reference (job_id text references public.jobs(id))")
            conn.execute("insert into public.extra_reference values ('ashby:blocked')")
        self.assertIsNone(self.delete_batch(NOW))
        self.job("ashby:next-batch", closed=OLD)
        self.assertTrue(cleanup.run_daily(NOW, delete_jobs=True, batch_size=1))
        self.assertEqual(self.remaining(), {"ashby:save-later", "ashby:blocked"})

    def test_deleted_rows_leave_laptop_candidates_and_clear_timers(self):
        now = datetime.now(timezone.utc)
        job_id = "jobright:abc"
        board_id = "workday:acme:123"
        old = now - timedelta(days=31)
        self.job(job_id, seen=old)
        self.job(board_id, title="Data Intern", seen=old)
        with db.connect() as conn:
            conn.execute("""insert into public.state_docs (name,kind,value)
                            values ('missing-feed:jobright','value',
                                    jsonb_build_object('missing', jsonb_build_object(
                                        %s::text, extract(epoch from %s::timestamptz))))""", (job_id, old + timedelta(days=1)))
            conn.execute("""insert into public.state_docs (name,kind,value)
                            values ('missing-board:workday:acme','value',
                                    jsonb_build_object('missing', jsonb_build_object(
                                        %s::text, 123, 'workday:acme:keep', 456)))""", (board_id,))
            self.assertEqual(conn.execute("select id from public.jobright_check_candidates").fetchall(), [(job_id,)])
            conn.execute("update public.jobs set closed_at = %s", (old,))
        self.assertEqual(self.delete_batch(now), 2)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select id from public.jobright_check_candidates").fetchall(), [])
            self.assertEqual(conn.execute("""select value->'missing' from public.state_docs
                                             where name = 'missing-feed:jobright'""").fetchone(), ({},))
            self.assertEqual(conn.execute("""select value->'missing' from public.state_docs
                                             where name = 'missing-board:workday:acme'""").fetchone(),
                             ({"workday:acme:keep": 456},))
