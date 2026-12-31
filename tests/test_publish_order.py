"""Check publication boundaries and failure handling without database or HTTP I/O."""
import copy
import hashlib
import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock, patch

import requests

import pipeline
import shortlinks
import watcher

TARGET = "https://jobs.example.com/roles/"
NOW = 1798675200


def short(key):
    return "https://go.vansh.nyc/" + key


class PublishOrderTests(unittest.TestCase):
    def setUp(self):
        self.log = []
        self.jobs = {}
        self.cache = {"links": {}}
        self.cfg = {"companies": [], "simplify": {"enabled": False}, "vanshb03": {"enabled": True}}
        self.previous_health = {}
        self.scan = watcher.DiscoveredJobs([], {})
        self.snapshot = {}
        self.health = {}

        def discovery(cfg):
            return copy.deepcopy(self.scan)

        def upsert(jobs, *args, **kwargs):
            self.log.append("upsert")
            new = {job["id"] for job in jobs} - self.jobs.keys()
            self.jobs.update((job["id"], dict(job)) for job in jobs)
            return new

        def summary(now):
            self.log.append("summary")
            return {"open_jobs": len(self.snapshot)}

        def save_health(health, *, confirm=None):
            self.log.append("health")
            self.health = copy.deepcopy(health)
            return confirm() if confirm else True

        def handoff(health):
            self.log.append("handoff")
            self.assertEqual(health["data"]["open_jobs"], len(self.snapshot))
            return True

        self.mock(pipeline.CONFIG_PATH.__class__, "read_text", side_effect=lambda: json.dumps(self.cfg))
        self.mock(pipeline.time, "time", return_value=NOW)
        self.mock(watcher, "SOURCE_HEALTH", {})
        self.mock(watcher, "discover", side_effect=discovery)
        self.mock(pipeline.state_db, "load_health", side_effect=lambda: self.previous_health)
        self.mock(pipeline.state_db, "save_health", side_effect=save_health)
        self.read_cache = self.mock(pipeline.state_db, "load_shortlink_parts", side_effect=self.load_cache)
        self.save_cache = self.mock(pipeline.state_db, "save_shortlink_parts", side_effect=self.store_cache)
        self.mock(pipeline.db, "sync_default_top_companies")
        self.mock(pipeline.db, "connect")
        self.mock(pipeline.db, "upsert_jobs", side_effect=upsert)
        self.mock(pipeline.db, "close_missing_feed_jobs", side_effect=lambda *a, **kw: self.log.append("feed close"))
        self.mock(pipeline.db, "close_missing_jobs", side_effect=lambda *a, **kw: self.log.append("board close"))
        self.mock(pipeline.db, "load_unresolved_vansh_jobs", side_effect=self.history)
        self.update = self.mock(pipeline.db, "update_resolved_job_urls", side_effect=self.backfill)
        self.refresh = self.mock(pipeline.db, "refresh_feed_snapshot", side_effect=self.refresh_snapshot)
        self.mock(pipeline.db, "read_data_summary", side_effect=summary)
        self.handoff = self.mock(pipeline, "publish_monitor_health", side_effect=handoff)
        self.head = self.mock(requests, "head", side_effect=self.redirect)
        self.mock(requests, "get", side_effect=AssertionError("unexpected GET"))
        self.mock(shortlinks.time, "sleep")
        self.mock(shortlinks.net_safety, "is_public_url", return_value=True)

    def mock(self, target, name, *args, **kwargs):
        item = patch.object(target, name, *args, **kwargs)
        self.addCleanup(item.stop)
        return item.start()

    @staticmethod
    def job(key):
        return {"id": "vanshb03:" + key, "url": short(key)}

    def load_cache(self, keys, legacy):
        return {"links": {key: entry.copy() for key, entry in self.cache["links"].items()
                          if key in keys}, "retry_at": self.cache.get("retry_at", 0)}

    def store_cache(self, changes, legacy):
        self.log.append("cache")
        self.cache["links"].update(changes["links"])
        self.cache.update({key: value for key, value in changes.items() if key != "links"})

    def history(self, now):
        self.log.append("history")
        return [dict(job) for job in self.jobs.values() if job["url"].startswith(short(""))]

    def refresh_snapshot(self):
        self.log.append("refresh")
        self.snapshot = copy.deepcopy(self.jobs)

    def backfill(self, jobs, originals, **kwargs):
        changed = 0
        for job in jobs:
            stored = self.jobs.get(job["id"])
            if stored and stored["url"] == originals[job["id"]] and stored["url"] != job["url"]:
                self.log.append("patch")
                stored["url"] = job["url"]
                changed += 1
        return changed

    def redirect(self, url, **kwargs):
        key = url.rsplit("/", 1)[1]
        self.log.append("network:" + key)
        return Mock(status_code=302, headers={"Location": TARGET + key})

    def test_jobs_closings_and_feed_publish_before_any_requests(self):
        self.jobs["vanshb03:old"] = self.job("old")
        self.scan.append(self.job("new"))
        self.assertEqual(pipeline.main(), 0)
        self.assertEqual(self.log, ["feed close", "upsert", "board close", "refresh", "history",
                                    "network:new", "network:old", "cache", "patch", "patch", "refresh",
                                    "summary", "health", "handoff"])
        self.assertEqual(self.snapshot["vanshb03:new"]["url"], TARGET + "new")
        self.assertEqual(self.snapshot["vanshb03:old"]["url"], TARGET + "old")
        self.assertEqual(self.health["new_jobs"], 1)

    def test_cleanup_uses_the_time_after_the_sync(self):
        cleanup_start = datetime(2027, 1, 15, 9, tzinfo=timezone.utc)
        scan_time = (cleanup_start - timedelta(minutes=1)).timestamp()
        self.mock(pipeline.time, "time", return_value=scan_time)
        self.mock(pipeline, "datetime").now.return_value = cleanup_start
        run_daily = self.mock(pipeline.cleanup, "run_daily")

        with patch.dict(os.environ, {"DATABASE_URL": "unused"}):
            self.assertEqual(pipeline.main(), 0)

        run_daily.assert_called_once_with(cleanup_start, delete_jobs=False)

    def test_disabling_either_switch_ignores_published_workday_link_removals(self):
        self.scan.link_checks = {"vanshb03:old": {
            "url": "https://acme.wd5.myworkdayjobs.com/Acme/job/US/Intern", "status": "removed"}}
        for enabled, vansh_enabled in ((False, True), (True, False)):
            with self.subTest(enabled=enabled, vansh_enabled=vansh_enabled):
                self.cfg["workday_link_checks"] = enabled
                self.cfg["vanshb03"]["enabled"] = vansh_enabled
                self.assertEqual(pipeline.main(), 0)
                self.assertEqual(pipeline.db.close_missing_feed_jobs.call_args.kwargs["workday_link_removals"], {})

    def test_workday_link_removal_yields_to_a_corrected_feed_url(self):
        self.cfg["workday_link_checks"] = True
        url = "https://acme.wd5.myworkdayjobs.com/Acme/job/US/Intern"
        checked, corrected, inactive = "vanshb03:checked", "vanshb03:corrected", "vanshb03:inactive"
        corrected_url = url + "_New"
        self.scan.link_checks = dict.fromkeys((checked, corrected, inactive), {"url": url, "status": "removed"})
        self.cache["links"]["checked"] = {"url": url}
        self.scan.extend([self.job("checked"), {"id": corrected, "url": corrected_url}])
        self.scan.workday_link_feed_jobs = [self.job("checked"), {"id": inactive, "url": corrected_url}]
        self.assertEqual(pipeline.main(), 0)
        self.assertEqual(pipeline.db.close_missing_feed_jobs.call_args.kwargs["workday_link_removals"],
                         {checked: url})
        self.assertEqual(self.snapshot[corrected]["url"], corrected_url)

    def test_change_log_failure_stages_committed_listings_and_returns_an_error(self):
        job = {"id": "greenhouse:acme:1", "url": "https://job-boards.greenhouse.io/acme/jobs/1"}
        self.scan.append(job)
        stage = self.mock(pipeline, "stage_candidates")

        def publish_then_fail():
            self.refresh_snapshot()
            raise RuntimeError("Feed changes were not recorded")

        self.refresh.side_effect = publish_then_fail
        self.assertEqual(pipeline.main(), 1)
        self.assertEqual(self.snapshot[job["id"]], job)
        stage.assert_called_once()
        self.assertEqual(stage.call_args.args[:2], ([job], {job["id"]}))

    def test_failed_upsert_commit_does_not_stage_listings(self):
        self.scan.append({"id": "greenhouse:acme:1", "url": "https://job-boards.greenhouse.io/acme/jobs/1"})
        pipeline.db.connect.return_value.__exit__.side_effect = RuntimeError("Commit failed")
        stage = self.mock(pipeline, "stage_candidates")
        self.assertEqual(pipeline.main(), 1)
        stage.assert_not_called()

    def test_cached_destination_is_published_directly(self):
        self.cache["links"]["hit"] = {"url": TARGET + "hit"}
        self.scan.append(self.job("hit"))
        self.assertEqual(pipeline.main(), 0)
        self.head.assert_not_called()
        self.save_cache.assert_not_called()
        self.refresh.assert_called_once_with()
        self.assertEqual(self.snapshot["vanshb03:hit"]["url"], TARGET + "hit")

    def test_legacy_copy_failure_leaves_cached_job_published_and_sends_health(self):
        self.scan.append(self.job("hit"))

        def load(keys, legacy=None):
            if legacy is not None:
                legacy.version = "old"
                legacy.parts = {"hit": {"url": TARGET + "hit"}}
            return {"links": {"hit": {"url": TARGET + "hit"}}}

        self.read_cache.side_effect = load
        self.save_cache.side_effect = RuntimeError("cache import failed")
        self.assertEqual(pipeline.main(), 1)
        self.head.assert_not_called()
        self.assertEqual(self.snapshot["vanshb03:hit"]["url"], TARGET + "hit")
        self.assertEqual(self.log[-3:], ["summary", "health", "handoff"])

    def test_nothing_to_resolve_does_not_read_cache(self):
        self.assertEqual(pipeline.main(), 0)
        self.read_cache.assert_not_called()
        self.save_cache.assert_not_called()
        self.refresh.assert_called_once_with()

    def test_redirect_uses_a_cached_hop_outside_the_initial_batch(self):
        self.cache["links"]["hop"] = {"url": TARGET + "final"}
        self.scan.append(self.job("new"))
        self.head.side_effect = None
        self.head.return_value = Mock(status_code=302, headers={"Location": short("hop")})
        self.assertEqual(pipeline.main(), 0)
        self.head.assert_called_once()
        self.assertEqual(self.snapshot["vanshb03:new"]["url"], TARGET + "final")
        self.assertEqual(self.save_cache.call_args.args[0]["links"], {"new": {"url": TARGET + "final"}})

    def test_cached_hop_read_failure_is_a_late_sync_failure(self):
        self.scan.append(self.job("new"))
        self.head.side_effect = None
        self.head.return_value = Mock(status_code=302, headers={"Location": short("hop")})
        self.read_cache.side_effect = [{}, ValueError("invalid hop cache")]
        self.assertEqual(pipeline.main(), 1)
        self.assertEqual(self.snapshot["vanshb03:new"]["url"], short("new"))
        self.save_cache.assert_not_called()
        self.assertEqual(self.log[-3:], ["summary", "health", "handoff"])

    def test_cached_chain_is_applied_before_publication(self):
        self.cache["links"].update({"new": {"url": short("hop")}, "hop": {"url": TARGET + "final"}})
        self.scan.append(self.job("new"))
        self.assertEqual(pipeline.main(), 0)
        self.head.assert_not_called()
        self.refresh.assert_called_once_with()
        self.assertEqual(self.snapshot["vanshb03:new"]["url"], TARGET + "final")

    def test_failed_request_leaves_job_visible_and_backs_off(self):
        self.scan.append(self.job("slow"))
        self.head.side_effect = requests.Timeout()
        self.assertEqual(pipeline.main(), 0)
        self.assertEqual(pipeline.main(), 0)
        self.head.assert_called_once()
        self.assertEqual(self.snapshot["vanshb03:slow"]["url"], short("slow"))
        self.assertEqual(self.cache["links"]["slow"], {"retry_at": NOW + 86400})
        self.assertEqual(self.refresh.call_count, 2)

    def test_new_jobs_use_the_shared_request_budget_before_rediscovered_old_jobs(self):
        self.jobs["vanshb03:old"] = self.job("old")
        self.scan.extend([self.job("old"), self.job("new")])
        with patch.object(shortlinks, "MAX_REQUESTS", 1):
            self.assertEqual(pipeline.main(), 0)
        self.assertEqual([event for event in self.log if event.startswith("network:")], ["network:new"])
        self.assertEqual(self.snapshot["vanshb03:old"]["url"], short("old"))

    def test_a_guarded_update_that_changes_no_row_needs_no_second_refresh(self):
        self.scan.append(self.job("new"))
        self.update.side_effect = None
        self.update.return_value = 0
        self.assertEqual(pipeline.main(), 0)
        self.refresh.assert_called_once_with()
        self.save_cache.assert_called_once()

    def test_history_resolver_cache_and_patch_failures_keep_publication_and_send_health(self):
        for phase in ("history", "lookup", "cache", "patch", "refresh"):
            with self.subTest(phase=phase):
                self.jobs.clear()
                self.cache["links"].clear()
                self.log.clear()
                self.scan[:] = [self.job("new")]
                targets = {"history": (pipeline.db.load_unresolved_vansh_jobs, self.history),
                           "lookup": (self.head, self.redirect), "cache": (self.save_cache, self.store_cache),
                           "patch": (self.update, self.backfill), "refresh": (self.refresh, self.refresh_snapshot)}
                operation, normal = targets[phase]
                error = RuntimeError(phase + " failed")
                operation.side_effect = error
                try:
                    # Keep the first refresh functional and fail only the conditional second one.
                    if phase == "refresh":
                        def refresh_then_fail():
                            if "refresh" in self.log:
                                raise error
                            self.refresh_snapshot()
                        operation.side_effect = refresh_then_fail
                    self.assertEqual(pipeline.main(), 1)
                finally:
                    operation.side_effect = normal
                self.assertEqual(self.snapshot["vanshb03:new"]["url"], short("new"))
                self.assertEqual(self.log[-3:], ["summary", "health", "handoff"])
                self.assertEqual(self.health["new_jobs"], 1)
                self.assertEqual(self.health["data"]["open_jobs"], 1)
                if phase == "cache":
                    self.assertNotIn("patch", self.log)

    def test_late_failure_forgets_skipped_workday_marker_and_does_not_advance_it(self):
        self.cfg["workday_source"] = "laptop"
        stamp = datetime.fromtimestamp(NOW - 60, timezone.utc)
        marker = {"config_hash": hashlib.sha256(json.dumps(self.cfg, sort_keys=True).encode("ascii")).hexdigest(),
                  "fetched_at": stamp.isoformat(), "matching_jobs": 6}
        source = watcher.LAPTOP_RESULTS_URL
        self.previous_health = {"sources": {source: {"ok": True}}, "workday_processed": marker}
        self.scan = watcher.DiscoveredJobs([self.job("new")], {}, unchanged_sources=frozenset({source}))
        self.mock(pipeline.os, "environ", {"DATABASE_URL": "mock"})
        self.mock(pipeline.workday_results, "read_results_db",
                  return_value=Mock(spec=pipeline.workday_results.UnchangedResults))
        forget = self.mock(pipeline.state_db, "forget_workday_processed",
                           side_effect=lambda _marker: self.log.append("forget"))

        def discover(cfg):
            loader = watcher.WORKDAY_RESULTS_LOADER
            assert loader is not None
            loader([])
            return self.scan

        watcher.discover.side_effect = discover
        self.save_cache.side_effect = RuntimeError("cache failed")
        self.assertEqual(pipeline.main(), 1)
        forget.assert_called_once_with(marker)
        self.assertNotIn("workday_processed", self.health)
        self.assertEqual(self.health["matching_jobs"], 7)
        self.assertEqual(self.log[-4:], ["forget", "summary", "health", "handoff"])
