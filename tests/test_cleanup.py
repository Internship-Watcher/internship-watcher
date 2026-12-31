from datetime import datetime, timezone
import unittest
from unittest.mock import patch

import psycopg

import cleanup
from project_config import validate_config

NOW = datetime(2027, 1, 15, tzinfo=timezone.utc)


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
