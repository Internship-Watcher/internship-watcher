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
    def test_exports_quiet_evidence_and_source_counts_without_internal_history(self):
        health = {"last_completed_scan": 1000, "sources": {
            "board": {"ok": True, "empty_since": 10, "raw_scan_at": 999},
            "list": {"ok": True, "empty_since": 0, "raw_scan_at": 998, "empty_grace_hours": 5},
            "unchecked": {"ok": True, "empty_since": 20},
        }, "data": {"open_jobs_by_source": {"workday": 1, "private": "job title"},
                    "open_jobs_by_source_24h_max": {"workday": 55, "lever": "unknown"}},
            "open_jobs_by_source_hourly": {"workday": [[0, 55]]}}
        with patch.dict(os.environ, {"PIPELINE_HEALTH_URL": "https://monitor.test/health",
                                     "PIPELINE_HEALTH_TOKEN": "test-token"}, clear=True), \
             patch("pipeline.requests.post", return_value=Mock(status_code=204)) as post:
            self.assertTrue(pipeline.publish_monitor_health(health))
        payload = post.call_args.kwargs["json"]
        self.assertEqual(payload["sources"], {
            "board": {"ok": True, "empty_since": 10, "raw_scan_at": 999},
            "list": {"ok": True, "empty_since": 0, "raw_scan_at": 998, "empty_grace_hours": 5},
            "unchecked": {"ok": True},
        })
        self.assertEqual(payload["data"]["open_jobs_by_source"], {"workday": 1})
        self.assertEqual(payload["data"]["open_jobs_by_source_24h_max"], {"workday": 55})
        self.assertNotIn("open_jobs_by_source_hourly", payload)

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

    def test_pipeline_exports_saved_health_and_fails_if_handoff_fails(self):
        cfg = {"companies": [], "simplify": {"enabled": False}, "jobright": {"enabled": False}}
        sources = {"board": {"ok": False, "error": "HTTP 500", "failing_since": 1}}
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
             patch.object(pipeline.watcher, "validate_config"), \
             patch.object(pipeline.watcher, "discover", side_effect=lambda cfg: pipeline.watcher.SOURCE_HEALTH.update(sources) or []), \
             patch.dict(pipeline.watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(pipeline.state_db, "load_health", return_value={}), \
             patch.object(pipeline.state_db, "save_health") as save, \
             patch.object(pipeline.db, "sync_default_top_companies"), \
             patch.object(pipeline.db, "connect"), \
             patch.object(pipeline.db, 'refresh_feed_snapshot'), \
             patch.object(pipeline.db, "upsert_jobs", return_value=[]), \
             patch.object(pipeline.db, "close_missing_jobs"), \
             patch.object(pipeline, "publish_monitor_health", return_value=False) as publish, \
             patch.object(pipeline, "health_exit_code", return_value=0):
            self.assertEqual(pipeline.main(), 1)
        publish.assert_called_once_with(save.call_args.args[0])

    def test_failed_health_read_or_save_fails_the_run_before_stale_timers_are_published(self):
        cfg = {"companies": [], "simplify": {"enabled": False}, "jobright": {"enabled": False}}
        with patch.object(pipeline.CONFIG_PATH.__class__, "read_text", return_value=json.dumps(cfg)), \
             patch.object(pipeline.watcher, "validate_config"), \
             patch.object(pipeline.watcher, "discover", return_value=[]), \
             patch.dict(pipeline.watcher.SOURCE_HEALTH, {}, clear=True), \
             patch.object(pipeline.state_db, "load_health", return_value={}) as load, \
             patch.object(pipeline.state_db, "save_health") as save, \
             patch.object(pipeline.db, "sync_default_top_companies"), \
             patch.object(pipeline.db, "connect"), \
             patch.object(pipeline.db, "refresh_feed_snapshot"), \
             patch.object(pipeline.db, "upsert_jobs", return_value=[]), \
             patch.object(pipeline.db, "close_missing_jobs"), \
             patch.object(pipeline, "publish_monitor_health", return_value=True) as publish, \
             contextlib.redirect_stderr(io.StringIO()):
            save.side_effect = OSError("timeout")
            self.assertEqual(pipeline.main(), 1)
            publish.assert_not_called()
            save.reset_mock(side_effect=True)
            load.side_effect = OSError("timeout")
            with self.assertRaises(OSError):
                pipeline.main()
            save.assert_not_called()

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
