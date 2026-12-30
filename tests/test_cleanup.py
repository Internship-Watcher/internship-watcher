from datetime import datetime, timezone
import unittest
from unittest.mock import DEFAULT, patch

import psycopg

import cleanup
from project_config import validate_config

NOW = datetime(2027, 1, 15, 9, tzinfo=timezone.utc)


class CleanupTests(unittest.TestCase):
    def test_job_cleanup_switch_requires_boolean(self):
        validate_config({"companies": []})
        validate_config({"companies": [], "delete_old_jobs": True})
        for value in ("false", 1, None):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "delete_old_jobs"):
                validate_config({"companies": [], "delete_old_jobs": value})

    @patch("cleanup._connect", side_effect=psycopg.OperationalError("private connection detail"))
    def test_connection_failure_is_best_effort(self, connect):
        self.assertFalse(cleanup.run_daily(NOW))
        connect.assert_called_once()

    @patch("cleanup._connect")
    def test_already_claimed_day_only_checks_checkpoint(self, connect):
        conn = connect.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = None
        self.assertFalse(cleanup.run_daily(NOW, delete_jobs=True))
        self.assertEqual(conn.execute.call_count, 2)  # limits and checkpoint

    @patch("cleanup._connect")
    def test_night_window(self, connect):
        conn = connect.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = None
        for hour, minute, in_window in ((8, 59, False), (9, 0, True), (11, 59, True), (12, 0, False)):
            with self.subTest(hour=hour, minute=minute):
                connect.reset_mock()
                self.assertFalse(cleanup.run_daily(NOW.replace(hour=hour, minute=minute)))
                self.assertEqual(connect.call_count, int(in_window))

    @patch("cleanup._connect")
    def test_idle_timeout_is_local_and_disconnect_is_best_effort(self, connect):
        conn = connect.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = (1,)
        conn.execute.return_value.rowcount = 0

        def execute(query, *args):
            if query == cleanup._DELETE_JOBS:
                raise psycopg.errors.IdleInTransactionSessionTimeout()
            return DEFAULT

        conn.execute.side_effect = execute
        self.assertTrue(cleanup.run_daily(NOW, delete_jobs=True))
        conn.execute.assert_any_call("set local idle_in_transaction_session_timeout = '3s'")
        conn.execute.assert_any_call(cleanup._DELETE_JOBS)
