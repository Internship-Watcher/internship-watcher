"""The pipeline must hand compact source failures to the durable monitor."""
import contextlib
import io
import json
import os
import unittest
from unittest.mock import Mock, patch

import pipeline
from source_health import build_health


class MonitorHealthTests(unittest.TestCase):
    def test_health_export_sends_only_monitor_fields_and_retries(self):
        health = {"last_completed_scan": 1000, "sources": {
            "board": {"ok": False, "failing_since": 10, "error": "private response body", "issue": 123}}}
        response = Mock(status_code=204)
        with patch.dict(os.environ, {"PIPELINE_HEALTH_URL": "https://monitor.test/health",
                                     "PIPELINE_HEALTH_TOKEN": "test-token"}, clear=True), \
             patch("pipeline.requests.post", side_effect=[OSError("secret"), response]) as post, \
             patch("pipeline.time.sleep"):
            self.assertTrue(pipeline.publish_monitor_health(health))
        self.assertEqual(post.call_count, 2)
        self.assertEqual(post.call_args.kwargs["json"], {"last_completed_scan": 1000, "sources": {
            "board": {"ok": False, "failing_since": 10}}})
        self.assertEqual(post.call_args.kwargs["headers"]["Authorization"], "Bearer test-token")
        self.assertFalse(post.call_args.kwargs["allow_redirects"])

    def test_optional_export_skips_unconfigured_local_runs(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertTrue(pipeline.publish_monitor_health({}))

    def test_partial_configuration_or_exhausted_delivery_fails_without_secret_logging(self):
        for env in [
            {"PIPELINE_HEALTH_URL": "https://monitor.test/health"},
            {"PIPELINE_HEALTH_URL": "http://monitor.test/health", "PIPELINE_HEALTH_TOKEN": "test-token"},
            {"PIPELINE_HEALTH_URL": "https://monitor.test/health", "PIPELINE_HEALTH_TOKEN": "test-token"},
        ]:
            output = io.StringIO()
            with patch.dict(os.environ, env, clear=True), \
                 patch("pipeline.requests.post", side_effect=OSError("test-token")), \
                 patch("pipeline.time.sleep"), contextlib.redirect_stderr(output):
                self.assertFalse(pipeline.publish_monitor_health({"sources": {}}))
            self.assertNotIn("test-token", output.getvalue())

    def test_skipped_outage_start_survives_retries_but_hourly_throttle_is_not_outage(self):
        def build(sources, previous, now):
            return build_health(sources, previous, now=now, matching_jobs=0, new_jobs=0,
                                pending_deliveries=0, sync_error=None)["sources"]
        first = build({"board": {"ok": False, "skipped": True, "error": "laptop board skipped"}}, {}, 100)
        self.assertEqual(first["board"]["unavailable_since"], 100)
        second = build({"board": {"ok": False, "skipped": True, "error": "laptop board skipped"}}, first, 200)
        self.assertEqual(second["board"]["unavailable_since"], 100)
        recovered = build({"board": {**second["board"], "ok": True, "skipped": False}}, second, 300)
        self.assertNotIn("unavailable_since", recovered["board"])
        throttled = build({"board": {"ok": False, "skipped": True, "error": "Workday hourly throttle"}}, {}, 300)
        self.assertNotIn("unavailable_since", throttled["board"])


if __name__ == "__main__":
    unittest.main()
