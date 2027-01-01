from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import psycopg
from psycopg.types.json import Jsonb

import db


NOW = datetime(2027, 1, 5, 12, tzinfo=timezone.utc)
TEST_URL = os.environ.get("TEST_DATABASE_URL")
ROOT = Path(__file__).resolve().parents[1]


class SuppressionTests(unittest.TestCase):
    def test_source_keys_and_posted_dates(self):
        import alert_suppression as alerts

        self.assertEqual(alerts.source_prefix("workday:acme:/job/1"), "workday:acme:")
        self.assertEqual(alerts.source_prefix("oracle:acme.example/CX_1:42"), "oracle:acme.example/CX_1:")
        self.assertEqual(alerts.source_prefix("jobright:abc"), "jobright:")
        self.assertEqual(alerts.posted_at({"date_posted": NOW.timestamp()}), NOW)
        self.assertEqual(alerts.posted_at({"posted_date": "2027-01-05"}), NOW.replace(hour=0))
        for value in ("yesterday", "infinity", float("inf"), None):
            self.assertIsNone(alerts.posted_at({"posted_at": value}))

    def test_insert_only_rules_and_exact_boundaries(self):
        import alert_suppression as alerts

        burst = [f"simplify:{n}" for n in range(151)]
        threshold = [f"vanshb03:{n}" for n in range(150)]
        eligible = alerts.release_candidates(
            {id_: None for id_ in burst + threshold} | {
                "greenhouse:acme:exact": NOW - timedelta(hours=72),
                "greenhouse:acme:old": NOW - timedelta(hours=72, seconds=1),
                "greenhouse:other:1": None,
            }, NOW,
        )
        self.assertEqual(set(eligible), {"vanshb03:", "greenhouse:acme:", "greenhouse:other:"})
        self.assertEqual(eligible["greenhouse:acme:"], ["greenhouse:acme:exact"])
        self.assertEqual(set(eligible["vanshb03:"]), set(threshold))


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class SuppressionDatabaseTests(unittest.TestCase):
    def build(self, conn):
        self.addCleanup(conn.close)
        conn.execute("drop schema if exists public cascade; create schema public; drop schema if exists auth cascade")
        conn.execute("drop role if exists anon, authenticated, service_role")
        conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
        for migration in sorted((ROOT / "supabase/migrations").glob("*.sql")):
            conn.execute(migration.read_bytes())

    def test_a_failed_classification_is_retried_by_the_next_run(self):
        assert TEST_URL
        with psycopg.connect(TEST_URL) as conn:
            self.build(conn)
            known, first, second = ({"id": f"greenhouse:known:{name}"} for name in ("old", "first", "second"))
            db.upsert_jobs([known], NOW - timedelta(days=1), conn=conn)

            def suppressed():
                return dict(conn.execute("select id, alert_suppressed from public.jobs where id <> %s",
                                         (known["id"],)).fetchall())

            def fail(conn, *_args):
                conn.execute("select 1 / 0")

            with patch("alert_suppression.release_new_jobs", side_effect=fail), self.assertLogs(level="WARNING"):
                db.upsert_jobs([known, first], NOW, conn=conn)
            self.assertEqual(suppressed(), {first["id"]: True}, "the job itself is still saved")
            db.upsert_jobs([known, first, second], NOW + timedelta(minutes=10), conn=conn)
            self.assertEqual(suppressed(), {first["id"]: False, second["id"]: False})
            self.assertIsNone(conn.execute("select from public.state_docs where name = 'alert-retry'").fetchone())

            # Alerts only look back an hour, so an older failure is dropped instead of kept forever.
            third, fourth = ({"id": f"greenhouse:known:{name}"} for name in ("third", "fourth"))
            with patch("alert_suppression.release_new_jobs", side_effect=fail), self.assertLogs(level="WARNING"):
                db.upsert_jobs([third], NOW + timedelta(hours=2), conn=conn)
            db.upsert_jobs([fourth], NOW + timedelta(hours=4), conn=conn)
            values = suppressed()
            self.assertTrue(values[third["id"]])
            self.assertFalse(values[fourth["id"]])
            conn.rollback()

    def test_upsert_uses_actual_insert_count_and_first_source_history(self):
        assert TEST_URL
        with psycopg.connect(TEST_URL) as conn:
            self.build(conn)
            old = [{"id": "greenhouse:known:old"}, {"id": "simplify:old"}]
            db.upsert_jobs(old, NOW - timedelta(days=1), conn=conn)
            # A campus board can be read for months before its first posting. The empty
            # placeholder is what a Workday upsert creates before a board's first scan.
            for board, value in (("greenhouse:campus", {"checked_at": 1, "missing": {}}),
                                 ("greenhouse:placeholder", {})):
                conn.execute("insert into public.state_docs (name, kind, value) values (%s, 'value', %s)",
                             ("missing-board:" + board, Jsonb(value)))
            # Interleave another board so the feed's actual inserts span two write batches.
            jobs = [{"id": "greenhouse:known:fresh", "posted_at": NOW},
                    {"id": "greenhouse:unknown:first"},
                    {"id": "greenhouse:campus:first"}, {"id": "greenhouse:placeholder:first"}]
            jobs += [{"id": f"greenhouse:big:{n}"} for n in range(999)]
            jobs += [{"id": f"simplify:{n}"} for n in range(150)]
            jobs.insert(0, {"id": "simplify:0"})
            jobs.insert(1, {"id": "simplify:150"})
            db.upsert_jobs(old + jobs, NOW, conn=conn)
            values = dict(conn.execute("select id, alert_suppressed from public.jobs").fetchall())
            self.assertFalse(values["greenhouse:known:fresh"])
            self.assertTrue(values["greenhouse:known:old"])
            self.assertTrue(values["greenhouse:unknown:first"])
            self.assertFalse(values["greenhouse:campus:first"])
            self.assertTrue(values["greenhouse:placeholder:first"])
            self.assertTrue(all(values[f"simplify:{n}"] for n in range(151)))
            db.upsert_jobs([{"id": "greenhouse:known:fresh", "posted_at": NOW - timedelta(days=5)}],
                           NOW + timedelta(hours=1), conn=conn)
            self.assertEqual(conn.execute(
                "select posted_at, alert_suppressed from public.jobs where id = 'greenhouse:known:fresh'"
            ).fetchone(), (NOW - timedelta(days=5), False))
            conn.rollback()
