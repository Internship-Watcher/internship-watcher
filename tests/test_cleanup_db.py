"""Run only against a disposable TEST_DATABASE_URL (the public schema is reset)."""
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import psycopg

import cleanup
import db
import watcher
from job_utils import term_matches
from test_seasons import SEASON_CASES

TEST_URL = os.environ.get("TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2027, 1, 15, 12, tzinfo=timezone.utc)
OLD = NOW - timedelta(days=15)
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
            terms=(), closed=None, url=None, seen=OLD):
        with db.connect() as conn:
            conn.execute("""insert into public.jobs (id, identity, source, company, title, location, url,
                                                    terms, first_seen, last_seen, closed_at)
                            values (%s,%s,%s,%s,%s,'Remote',%s,%s,%s,%s,%s)""",
                         (job_id, identity or job_id, job_id.split(":")[0], company, title,
                          url or f"https://example.test/{job_id}", list(terms), seen, seen, closed))

    def remaining(self):
        with db.connect() as conn:
            return {row[0] for row in conn.execute("select id from public.jobs")}

    def test_sql_and_discovery_agree_on_past_seasons(self):
        for i, (title, terms, _) in enumerate(SEASON_CASES):
            self.job(f"ashby:{i}", title=title, terms=terms)
        eligible = {f"ashby:{i}" for i, (title, terms, _) in enumerate(SEASON_CASES)
                    if term_matches({"title": title, "terms": terms}, [], today=NOW.date())}
        count = len(SEASON_CASES) - len(eligible)
        self.assertEqual(cleanup.preview(NOW), (count, 0))
        self.assertEqual(self.delete_batch(NOW), count)
        self.assertEqual(self.remaining(), eligible)

    def test_past_open_job_cannot_return_through_discovery_and_upsert(self):
        cfg = {"companies": [{"ats": "ashby", "board": "acme", "name": "Acme"}],
               "simplify": {"enabled": False}, "terms": ["Winter 2027", "Spring 2027"]}
        listings = [
            {"id": f"ashby:acme:{season.lower()}", "company": "Acme", "title": f"{season} 2027 Intern",
             "url": f"https://jobs.ashbyhq.com/acme/{season.lower()}"}
            for season in ("Winter", "Spring")
        ]
        with patch.dict(watcher.ATS_FETCHERS, {"ashby": lambda board: listings}):
            before = datetime(2026, 12, 31, tzinfo=timezone.utc)
            self.assertEqual(db.upsert_jobs(watcher.discover(cfg, today=before.date()), before),
                             {"ashby:acme:winter", "ashby:acme:spring"})
            rollover = datetime(2027, 1, 1, tzinfo=timezone.utc)
            self.assertEqual(self.delete_batch(rollover), 1)
            self.assertEqual(db.upsert_jobs(watcher.discover(cfg, today=rollover.date()), rollover), set())
        self.assertEqual(self.remaining(), {"ashby:acme:spring"})

    def test_closed_cutoff_and_reopen_after_preview(self):
        self.job("ashby:reopens", closed=OLD)
        self.job("ashby:cutoff", closed=NOW - timedelta(days=14))
        self.job("ashby:recent", closed=NOW - timedelta(days=13))
        self.assertEqual(cleanup.preview(NOW), (0, 2))
        db.upsert_jobs([{"id": "ashby:reopens", "url": "https://example.test/reopened"}], NOW)
        self.assertEqual(self.delete_batch(NOW), 1)
        self.assertEqual(self.remaining(), {"ashby:reopens", "ashby:recent"})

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
        self.assertEqual(cleanup.preview(NOW), (0, 1))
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
        self.assertEqual(cleanup.preview(NOW), (0, 2))
        self.assertEqual(self.delete_batch(NOW), 2)
        self.assertEqual(self.remaining(),
                         {"greenhouse:exact", "simplify:exact", "smartrecruiters:fuzzy",
                          "vanshb03:fuzzy", "simplify:fuzzy-other-company"})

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
            conn.execute("update public.jobs set closed_at = %s where id = 'vanshb03:fuzzy'", (now - timedelta(days=15),))
            conn.execute("insert into public.user_jobs (user_id, job_id) values (%s,'ashby:fuzzy')", (USER,))
        self.assertEqual(cleanup.preview(now), (0, 0))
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
        self.assertEqual(cleanup.preview(NOW), (0, 2))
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
        old = now - timedelta(days=15)
        self.job(job_id, title="Winter 2000 Intern", seen=old)
        self.job(board_id, title="Winter 2000 Intern", seen=old)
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
        self.assertEqual(self.delete_batch(now), 2)
        with db.connect() as conn:
            self.assertEqual(conn.execute("select id from public.jobright_check_candidates").fetchall(), [])
            self.assertEqual(conn.execute("""select value->'missing' from public.state_docs
                                             where name = 'missing-feed:jobright'""").fetchone(), ({},))
            self.assertEqual(conn.execute("""select value->'missing' from public.state_docs
                                             where name = 'missing-board:workday:acme'""").fetchone(),
                             ({"workday:acme:keep": 456},))
