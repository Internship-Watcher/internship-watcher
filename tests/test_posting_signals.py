import io
import json
import os
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any, LiteralString
from unittest.mock import patch

import psycopg

from posting_signals import run, stage_candidates, write_signals
from publish_postings import publish


class CandidateTests(unittest.TestCase):
    def test_rejects_bad_scan_rows_before_writing_the_batch(self):
        good = {"job_id": "greenhouse:acme:1", "signals": {"pay": "$25/hour"}, "scanned_ms": 1000}
        bad = [
            {**good, "job_id": "simplify:" + "a" * 504},
            {**good, "job_id": "bad\0id"},
            {**good, "job_id": "long-pay", "signals": {"pay": "$" * 66}},
            {**good, "job_id": "empty-pay", "signals": {"pay": ""}},
            {**good, "job_id": "invalid-pay", "signals": {"pay": "bad\ud800"}},
            {**good, "job_id": "bad-sponsorship", "signals": {"sponsorship": True}},
            {**good, "job_id": "extra-signal", "signals": {"extra": "field"}},
            {**good, "job_id": "extra-field", "extra": "bad\0text"},
            {**good, "job_id": "zero-time", "scanned_ms": 0},
            {**good, "job_id": "big-time", "scanned_ms": 2**63},
            {"job_id": "missing-time", "signals": {}},
            good,
        ]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            path.write_text("[]")
            count = len(bad) + 1
            result = {"eligible": count, "attempted": count, "checked": count, "failed": 0, "rows": [good, *bad]}
            with (patch.dict(os.environ, {"POSTING_CANDIDATES": str(path), "DATABASE_URL": "mock"}),
                  patch("posting_signals.subprocess.run") as node, patch("posting_signals.psycopg.connect"),
                  patch("posting_signals.write_signals", return_value=1) as write,
                  redirect_stdout(io.StringIO()) as output):
                node.return_value.stdout = json.dumps(result)
                run()
            self.assertEqual(write.call_args.args[1], [good])
            self.assertIn(f"{len(bad)} rejected", output.getvalue())

    def test_scan_log_counts_attempted_but_unchecked_jobs_as_left_over(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            path.write_text("[]")
            result = {"eligible": 305, "attempted": 300, "checked": 10, "failed": 1, "rows": []}
            with (patch.dict(os.environ, {"POSTING_CANDIDATES": str(path)}),
                  patch("posting_signals.subprocess.run") as node, redirect_stdout(io.StringIO()) as output):
                node.return_value.stdout = json.dumps(result)
                run()
            self.assertIn("295 left for the full scan", output.getvalue())

    def test_only_new_candidates_and_last_copy(self):
        jobs = [
            {"id": "greenhouse:acme:1"},
            {"id": "ashby:acme:old"},
            {"id": "simplify:2", "url": "https://boards.greenhouse.io/acme/jobs/2"},
            {"id": "vanshb03:3", "url": "https://evil.test/"},
            {"id": "workday:acme:4"},
            {"id": "jobright:5", "url": "https://boards.greenhouse.io/acme/jobs/5"},
            {"id": "smartrecruiters:acme:6"},
            {"id": "simplify:2", "url": "https://job-boards.greenhouse.io/acme/jobs/2"},
        ]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            with patch.dict(os.environ, {"POSTING_CANDIDATES": str(path)}):
                stage_candidates(jobs, {job["id"] for job in jobs} - {"ashby:acme:old"})
                self.assertEqual(json.loads(path.read_text()), [
                    {"id": "greenhouse:acme:1", "url": ""},
                    {"id": "simplify:2", "url": jobs[-1]["url"]},
                ])
            with patch.dict(os.environ, {"POSTING_CANDIDATES": str(path / "bad")}):
                stage_candidates(jobs, {"greenhouse:acme:1"})

    def test_empty_candidates_do_not_create_a_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            with patch.dict(os.environ, {"POSTING_CANDIDATES": str(path)}):
                stage_candidates([{"id": "workday:acme:1"}], {"workday:acme:1"})
                self.assertFalse(path.exists())


    def test_newly_resolved_urls_are_staged_without_old_backfills(self):
        target = "https://jobs.lever.co/acme/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            with patch.dict(os.environ, {"POSTING_CANDIDATES": str(path)}):
                stage_candidates([{"id": "vanshb03:new", "url": "https://go.vansh.nyc/new"}], {"vanshb03:new"},
                                 {"vanshb03:new": target, "vanshb03:old": target})
            self.assertEqual(json.loads(path.read_text()), [{"id": "vanshb03:new", "url": target}])

    def test_an_unexpected_staging_error_is_nonfatal(self):
        with (patch.dict(os.environ, {"POSTING_CANDIDATES": "/unused/candidates.json"}),
              patch("posting_signals._possible_board", side_effect=RuntimeError),
              redirect_stdout(io.StringIO()) as output):
            stage_candidates([{"id": "greenhouse:acme:1"}], {"greenhouse:acme:1"})
        self.assertIn("could not be staged", output.getvalue())

    def test_empty_and_failed_scans_are_nonfatal_and_never_connect(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "new.json"
            with (patch.dict(os.environ, {"POSTING_CANDIDATES": str(path)}),
                  patch("posting_signals.subprocess.run", side_effect=FileNotFoundError) as node,
                  patch("posting_signals.psycopg.connect") as connect, redirect_stdout(io.StringIO()) as output):
                run()
                node.assert_not_called()
                path.write_text("[]")
                run()
                node.assert_called_once()
                connect.assert_not_called()
            lines = output.getvalue().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertIn("0 attempted", lines[0])
            self.assertIn("error=FileNotFoundError", lines[1])


@unittest.skipUnless(os.getenv("TEST_DATABASE_URL"), "requires disposable PostgreSQL")
class PostingSignalsDatabaseTests(unittest.TestCase):
    def test_public_reads_versions_and_atomic_full_cleanup(self):
        now = time.time_ns() // 1_000_000
        ids = ["greenhouse:sample:" + str(i) for i in range(4)]
        with psycopg.connect(os.environ["TEST_DATABASE_URL"]) as conn, conn.transaction(force_rollback=True):
            conn.execute("delete from public.posting_snapshot")
            conn.execute("delete from public.posting_signals")
            def scalar(query: LiteralString, params: tuple[Any, ...] = ()) -> Any:
                row = conn.execute(query, params).fetchone()
                assert row is not None
                return row[0]

            head = lambda: scalar("select public.posting_index_head()")
            self.assertEqual(head()["snapshot"], 0)
            prior = head()["signals"]
            write_signals(conn, [
                {"job_id": ids[0], "signals": {"pay": "$25/hour"}, "scanned_ms": now - 500},
                {"job_id": ids[1], "signals": {"sponsorship": "welcome"}, "scanned_ms": now - 200},
                {"job_id": ids[2], "signals": {}, "scanned_ms": now - 600},
            ])
            incremental_head = head()
            marker = incremental_head["signals"]
            self.assertGreater(marker, prior)
            self.assertEqual(head()["snapshot"], 0)
            conn.execute("insert into public.posting_signals values (%s, '{}', %s)", (ids[3], now - 49 * 3600_000))
            for role in ("anon", "authenticated"):
                conn.execute(f"set local role {role}")
                self.assertEqual(head()["signals"], marker)
                read = lambda revision: scalar("select public.read_posting_signals(%s)", (revision,))
                self.assertEqual({row["job_id"] for row in read(marker)}, set(ids[:3]))
                self.assertEqual({row[0] for row in conn.execute("select job_id from public.posting_signals")},
                                 set(ids[:3]))
                self.assertIsNone(read(prior))
                with self.assertRaises(psycopg.errors.InsufficientPrivilege), conn.transaction():
                    conn.execute("select version from public.posting_signal_state")
                for query in ("delete from public.posting_signals", "update public.posting_signals set signals = '{}'",
                              "insert into public.posting_signals values ('forbidden', '{}', 1)"):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege), conn.transaction():
                        conn.execute(query)
                conn.execute("reset role")

            payload = {"posting": {"updated": now, "checked": 2, "total": 2, "jobs": {}},
                       "simplify": {}, "vanshb03": {}}
            with conn.transaction(force_rollback=True):
                publish(conn, payload, started=now - 400, checked_ids=ids[:2])
                self.assertEqual(head()["snapshot"], now)
                self.assertGreater(head()["signals"], marker)
                self.assertGreater(head()["fullPublished"], incremental_head["published"])
                self.assertEqual({row[0] for row in conn.execute("select job_id from public.posting_signals")},
                                 set(ids[1:3]))
            self.assertEqual(head(), incremental_head)
            self.assertEqual(scalar("select count(*) from public.posting_signals"), 4)
