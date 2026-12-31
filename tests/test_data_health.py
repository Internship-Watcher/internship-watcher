"""Job-data sanity numbers the pipeline adds to its health summary for the alert Worker."""
import json
import os
import unittest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import db
import pipeline
from source_health import OPEN_JOBS_BASELINE_SECONDS, open_jobs_history

NOW = datetime(2026, 12, 15, 12, tzinfo=timezone.utc).timestamp()


def fake_conn(*results):
    """Connection whose execute() returns each result in turn; an Exception is raised instead."""
    conn = MagicMock()
    conn.__enter__.return_value = conn
    queue = list(results)

    def execute(query, params=None):
        result = queue.pop(0)
        if isinstance(result, Exception):
            raise result
        return MagicMock(fetchone=lambda: result)
    conn.execute.side_effect = execute
    return conn


class ReadDataSummaryTests(unittest.TestCase):
    def test_reads_three_cheap_numbers(self):
        newest = datetime(2026, 12, 15, 11, tzinfo=timezone.utc)
        conn = fake_conn((812,), (newest,), (1_765_700_000_000,))
        with patch.object(db, "connect", return_value=conn):
            summary = db.read_data_summary(NOW)
        self.assertEqual(summary, {"open_jobs": 812, "newest_first_seen": newest.timestamp(),
                                   "postings_snapshot_at": 1_765_700_000.0, "database_bytes": None, "alerts": None})
        # Each read stands alone: one failure must not abort the others' transaction.
        self.assertTrue(conn.autocommit)
        queries = [c.args[0] for c in conn.execute.call_args_list]
        # The activity window and deduplicated rows match the site's public feed.
        self.assertIn("from public.feed_jobs", queries[0])
        self.assertIn("last_seen >=", queries[0])
        self.assertEqual(conn.execute.call_args_list[0].args[1][1], 45)
        self.assertIn("max(first_seen)", queries[1])
        self.assertIn("posting_snapshot", queries[2])

    def test_a_failed_or_empty_read_is_unknown_not_an_error(self):
        conn = fake_conn(RuntimeError("boom"), (None,), None)
        with patch.object(db, "connect", return_value=conn):
            self.assertEqual(db.read_data_summary(NOW),
                             {"open_jobs": None, "newest_first_seen": None, "postings_snapshot_at": None, "database_bytes": None, "alerts": None})

    def test_no_database_is_all_unknown(self):
        with patch.object(db, "connect", side_effect=RuntimeError("DATABASE_URL is not set")):
            self.assertEqual(db.read_data_summary(NOW),
                             {"open_jobs": None, "newest_first_seen": None, "postings_snapshot_at": None, "database_bytes": None, "alerts": None})

    def test_source_counts_include_zeroes_and_use_the_site_window(self):
        conn = fake_conn((812,), (None,), (None,), ({"ashby": 400, "workday": 412},))
        with patch.object(db, "connect", return_value=conn):
            counts = db.read_data_summary(NOW).get("open_jobs_by_source")
        self.assertEqual(counts, dict.fromkeys(
            ("greenhouse", "lever", "smartrecruiters", "oracle", "simplify", "vanshb03", "hackedrico", "jobright", "usajobs"), 0)
            | {"ashby": 400, "workday": 412})
        query, params = conn.execute.call_args_list[3].args
        self.assertIn("from public.feed_jobs", query)
        self.assertIn("group by source", query)
        self.assertEqual(params[1], 45)


class OpenJobsHistoryTests(unittest.TestCase):
    def test_keeps_hourly_maxima_for_one_day(self):
        self.assertEqual(OPEN_JOBS_BASELINE_SECONDS, 24 * 3600)
        history = open_jobs_history([], 100, NOW)
        history = open_jobs_history(history, 120, NOW + 600)  # same hour: keep the max
        history = open_jobs_history(history, 90, NOW + 1200)
        self.assertEqual(history, [[NOW, 120]])
        history = open_jobs_history(history, 50, NOW + 3600)
        self.assertEqual(history, [[NOW, 120], [NOW + 3600, 50]])
        # The 12:00 bucket ages out once a full day has passed since it started.
        self.assertEqual(open_jobs_history(history, 60, NOW + 24 * 3600), [[NOW + 3600, 50], [NOW + 24 * 3600, 60]])

    def test_malformed_history_is_bounded_and_validated(self):
        for previous in (42, "bad", {}, True):
            with self.subTest(previous=previous):
                self.assertEqual(open_jobs_history(previous, 50, NOW), [[NOW, 50]])
        previous = [[NOW - 3600, 200], [NOW + 3600, 9999], [True, 9000],
                    [float("nan"), 9000], [float("inf"), 9000], [NOW, True],
                    [NOW, -1], [NOW, 2.5], [NOW, 2**53], [NOW - 1, 5000], [NOW - 7200, 300], [NOW - 3600, 250]]
        self.assertEqual(open_jobs_history(previous, None, NOW),
                         [[NOW - 7200, 300], [NOW - 3600, 250]])
        self.assertEqual(open_jobs_history([], True, NOW), [])
        self.assertEqual(open_jobs_history([], float("nan"), NOW), [])

    def test_unknown_count_keeps_history_and_bad_entries_are_dropped(self):
        history = [[NOW, 120], ["x", 1], [NOW, -1], None]
        self.assertEqual(open_jobs_history(history, None, NOW + 60), [[NOW, 120]])
        self.assertEqual(open_jobs_history(None, None, NOW), [])


class PipelineDataSummaryTests(unittest.TestCase):
    def run_pipeline(self, previous, summary):
        cfg = {"companies": [], "simplify": {"enabled": False}, "jobright": {"enabled": False}}
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
             patch.object(pipeline, "validate_config"), \
             patch.object(pipeline.watcher, "discover", return_value=[]), \
             patch.dict(pipeline.watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(pipeline.state_db, "load_health", return_value=previous), \
             patch.object(pipeline.state_db, "save_health") as save, \
             patch.object(pipeline.db, "sync_default_top_companies"), \
             patch.object(pipeline.db, "connect"), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, "close_missing_feed_jobs"), \
             patch.object(pipeline.db, "upsert_jobs", return_value=[]), \
             patch.object(pipeline.db, "close_missing_jobs"), \
             patch.object(pipeline.db, "read_data_summary", return_value=summary), \
             patch.object(pipeline.time, "time", return_value=NOW), \
             patch.object(pipeline, "publish_monitor_health", return_value=True) as publish:
            code = pipeline.main()
        return code, save.call_args.args[0], publish.call_args.args[0]

    def test_summary_numbers_and_rolling_max_reach_the_health_doc(self):
        summary = {"open_jobs": 800, "newest_first_seen": NOW - 60, "postings_snapshot_at": NOW - 3600}
        previous = {"open_jobs_hourly": [[NOW - 3600, 2000]]}
        code, saved, published = self.run_pipeline(previous, summary)
        self.assertEqual(code, 0)
        self.assertEqual(saved["data"], {**summary, "open_jobs_24h_max": 2000})
        self.assertEqual(saved["open_jobs_hourly"], [[NOW - 3600, 2000], [NOW, 800]])
        self.assertIs(published, saved)

    def test_malformed_history_does_not_fail_pipeline(self):
        summary = {"open_jobs": 42, "newest_first_seen": NOW - 60, "postings_snapshot_at": NOW - 3600}
        code, saved, _ = self.run_pipeline({"open_jobs_hourly": 42}, summary)
        self.assertEqual(code, 0)
        self.assertEqual(saved["data"], {**summary, "open_jobs_24h_max": 42})
        self.assertEqual(saved["open_jobs_hourly"], [[NOW, 42]])

    def test_failed_reads_are_reported_unknown_and_do_not_fail_the_run(self):
        unknown = {"open_jobs": None, "newest_first_seen": None, "postings_snapshot_at": None}
        code, saved, _ = self.run_pipeline({}, unknown)
        self.assertEqual(code, 0)
        self.assertEqual(saved["data"], {**unknown, "open_jobs_24h_max": None})

    def test_source_maxima_are_independent_and_unknown_reads_keep_history(self):
        summary = {"open_jobs": 500, "newest_first_seen": NOW - 60, "postings_snapshot_at": NOW,
                   "open_jobs_by_source": {"workday": 210, "ashby": 290}}
        previous = {"open_jobs_by_source_hourly": {
            "workday": [[NOW - 3600, 814]], "ashby": [[NOW - 24 * 3600, 900]],
        }}
        code, saved, _ = self.run_pipeline(previous, summary)
        self.assertEqual(code, 0)
        self.assertEqual(saved["data"].get("open_jobs_by_source_24h_max"), {"workday": 814, "ashby": 290})
        code, saved, _ = self.run_pipeline(saved, {**summary, "open_jobs_by_source": None})
        self.assertEqual(code, 0)
        self.assertIsNone(saved["data"].get("open_jobs_by_source_24h_max"))
        self.assertEqual(saved.get("open_jobs_by_source_hourly", {}).get("workday"),
                         [[NOW - 3600, 814], [NOW, 210]])


class MonitorPayloadTests(unittest.TestCase):
    def test_data_numbers_are_forwarded_and_only_known_keys(self):
        health = {"last_completed_scan": 1000, "sources": {},
                  "data": {"open_jobs": 5, "newest_first_seen": 900.5, "postings_snapshot_at": None,
                           "open_jobs_24h_max": 9, "private": "x"},
                  "open_jobs_hourly": [[0, 9]]}
        with patch.dict(os.environ, {"PIPELINE_HEALTH_URL": "https://monitor.test/health",
                                     "PIPELINE_HEALTH_TOKEN": "test-token"}, clear=True), \
             patch("pipeline.requests.post", return_value=MagicMock(status_code=204)) as post:
            self.assertTrue(pipeline.publish_monitor_health(health))
        self.assertEqual(post.call_args.kwargs["json"], {"last_completed_scan": 1000, "sources": {}, "data": {
            "database_bytes": None, "alerts": None, "open_jobs": 5, "newest_first_seen": 900.5, "postings_snapshot_at": None, "open_jobs_24h_max": 9}})


class DatabaseSizeTests(unittest.TestCase):
    def test_database_size_read_and_unknown(self):
        conn = fake_conn((1,), (None,), (None,), (None,), (262144000,))
        with patch.object(db, "connect", return_value=conn):
            self.assertEqual(db.read_data_summary(NOW)["database_bytes"], 262144000)
        with patch.object(db, "connect", side_effect=RuntimeError()):
            self.assertIsNone(db.read_data_summary(NOW)["database_bytes"])


if __name__ == "__main__":
    unittest.main()
