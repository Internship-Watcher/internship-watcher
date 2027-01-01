"""The sender's state reaches the alert Worker through the pipeline's health report."""
import os
import unittest
from unittest.mock import patch

import psycopg

import db

NOW = 1_798_750_000
TEST_URL = os.environ.get("TEST_DATABASE_URL")


@unittest.skipUnless(TEST_URL, "TEST_DATABASE_URL is not set")
class AlertStatusTests(unittest.TestCase):
    def setUp(self):
        assert TEST_URL
        self.conn = psycopg.connect(TEST_URL, autocommit=True)
        self.addCleanup(self.conn.close)
        self.addCleanup(self.conn.execute, """update public.alert_control set sends_enabled = false, pause_reason = null,
                                              last_tick_at = null, last_summary = null""")

    def status(self):
        url = TEST_URL
        assert url
        with patch.object(db, "connect", side_effect=lambda: psycopg.connect(url)):
            return db.read_data_summary(NOW)["alerts"]

    def test_off_by_default(self):
        self.assertEqual(self.status(), {"sends_enabled": False, "pause_reason": None, "last_tick_at": None, "failed": False, "problem": None})

    def test_reports_a_pause_and_a_failed_run(self):
        self.conn.execute("""update public.alert_control set sends_enabled = true, last_tick_at = to_timestamp(1798749000),
                             last_summary = '{"error": "tick_failed"}'""")
        self.assertEqual(self.status(), {"sends_enabled": True, "pause_reason": None, "last_tick_at": 1798749000, "failed": True, "problem": "tick_failed"})
        self.conn.execute("select public.alert_global_pause(gen_random_uuid(), 'bot_flagged')")
        status = self.status()
        self.assertEqual((status["sends_enabled"], status["pause_reason"]), (False, "bot_flagged"))

    def test_a_database_without_alerts_is_unknown_and_other_reads_still_work(self):
        self.conn.execute("alter table public.alert_control rename to alert_control_hidden")
        self.addCleanup(self.conn.execute, "alter table public.alert_control_hidden rename to alert_control")
        assert TEST_URL
        self.assertIsNone(self.status())
        with patch.object(db, "connect", side_effect=lambda: psycopg.connect(str(TEST_URL))):
            self.assertGreater(db.read_data_summary(NOW)["database_bytes"], 0)


if __name__ == "__main__":
    unittest.main()
